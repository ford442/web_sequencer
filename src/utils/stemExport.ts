import type { TrackKey } from '../constants/appDefaults';
import type { Bass2Params, SynthParams } from '../types';
import { audioBufferToWav } from './audioExport';
import { resolveSongTimeline, timelineDurationSeconds } from './songTimeline';
import { describeOfflineVocalSupport } from '../audio/offline/vocalOfflineSupport';
import {
    bass2ToSynthParams,
    renderDrumPattern,
    renderSynthPattern,
} from './patternRenderer';
import { createZipBlob } from './zipStore';
import { renderSamplerBankStem } from './stemExportVocal';
import {
    bounceBuffersThroughOfflineGraph,
    type OfflineGraphReport,
} from '../audio/offline/compileOfflineGraph';
import {
    getStoredSampleRatePref,
    resolveExportSampleRate,
} from './audioContextPolicy';
import { trackMuteSoloStore } from '../stores/trackMuteSoloStore';
import { mixerStore } from '../stores/mixerStore';
import { transportMixStore } from '../stores/transportMixStore';
import { OfflineMixer } from '../audio/mixer/renderStrip';
import { audioTrackStore } from '../stores/audioTrackStore';
import { noteFxStore } from '../stores/noteFxStore';
import { measurePassStarts } from '../sequencer/noteFx/chain';
import { noteFxLaneLookup } from '../sequencer/noteFx/runtime';
import { chainIsActive, type NoteFxTrack } from '../sequencer/noteFx/types';
import { trackLoopLength } from './songMeter';
import { NUM_STEPS } from '../constants';
import { automationStore } from '../stores/automationStore';
import {
    PCF_DRY_MASTER_SKIP_REASON,
    PCF_UNAVAILABLE_SKIP_REASON,
    resolveMasterPcfTimeline,
    resolveSynthLaneAutomation,
    withMasterPcfNotRendered,
} from '../audio/offline/offlineLaneAutomation';
import { getMasterPcf } from '../audio/pcf/masterPcf';
import {
    alignBufferLength,
    channelsToBuffer,
    downloadBlob,
    silentBuffer,
    stemFileName,
    throwIfAborted,
    type StemId,
} from './stemExportBuffers';
import { renderAudioTrackStems } from './stemExportAudioTracks';
import { createStem303Renderer, mergeRoutedAutomation, type Stem303Track } from './stemExport303';
import {
    createMixBus,
    type MixBusEngine,
} from '../audio/offline/mixBus/mixBus';
import {
    analyzeLoudness,
    normalizeToTarget,
    type LoudnessReport,
    type NormalizeResult,
} from '../audio/loudness';
import {
    describeDryFallback,
    enforceMasterCeiling,
    formatTruePeak,
    isDualMono,
    measureMasterPeak,
    resolveExportLimiter,
    sumToMono,
    type MasterCeilingAction,
    type MasterPeakReading,
    type MasterStemReport,
} from './stemMasterGuard';

import type {
    StemExportInput,
    StemExportMuteSolo,
    StemExportOptions,
    StemExportReport,
    StemFiles,
    StemMixBusReport,
} from './stemExportTypes';

export type { MasterStemReport } from './stemMasterGuard';
export type {
    StemExportInput,
    StemExportMuteSolo,
    StemExportOptions,
    StemExportParams,
    StemExportReport,
    StemExportSampleRate,
    StemFiles,
    StemMasterChain,
    StemMixBusReport,
} from './stemExportTypes';


/** Channel data of an AudioBuffer, mutable in place. */
function bufferChannels(buffer: AudioBuffer): Float32Array[] {
    const channels: Float32Array[] = [];
    for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
        channels.push(buffer.getChannelData(ch));
    }
    return channels;
}


export type { StemId } from './stemExportBuffers';

const STEM_RENDER_ORDER: Array<{ id: StemId; label: string }> = [
    { id: 'partA', label: 'Rendering LEAD (partA)…' },
    { id: 'partB', label: 'Rendering BASS (partB)…' },
    { id: 'bass2', label: 'Rendering BASS2…' },
    { id: 'drums', label: 'Rendering drums…' },
    { id: 'sampler-bank-1', label: 'Rendering sampler bank 1…' },
    { id: 'sampler-bank-2', label: 'Rendering sampler bank 2…' },
    { id: 'sampler-bank-3', label: 'Rendering sampler bank 3…' },
    { id: 'sampler-bank-4', label: 'Rendering sampler bank 4…' },
    { id: 'sampler-bank-5', label: 'Rendering sampler bank 5…' },
    { id: 'sampler-bank-6', label: 'Rendering sampler bank 6…' },
    { id: 'sampler-bank-7', label: 'Rendering sampler bank 7…' },
    { id: 'sampler-bank-8', label: 'Rendering sampler bank 8…' },
    { id: 'master', label: 'Building master stem…' },
];


/**
 * Renders dry per-track stems as aligned WAV files plus `metadata.json`.
 *
 * Per-track stems carry their mixer strip (fader, pan, EQ) and no master FX or
 * send returns. The master stem is the sample-aligned sum of
 * them, either exclusively (`masterChain: 'dry-exclusive'`) or bounced through
 * the live patch bay's master chain (`'live-patch'`, #1233). Everything renders
 * at the rate the sample-rate policy resolves to.
 *
 * `exportStemsToZip` zips these; the agent render hook (`window.__HYPHON_AGENT__`)
 * hands them back as bytes.
 */
export async function renderStemFiles(
    input: StemExportInput,
    options: StemExportOptions = {},
): Promise<StemFiles> {
    const {
        bitDepth = 16,
        useSongMode = true,
        masterChain = 'live-patch',
        signal,
        onProgress,
    } = options;

    // #1233: the render rate is the user's live policy, not a hardcoded 44.1k.
    // An explicit `sampleRate` (the export dialog's own choice) still wins.
    const sampleRatePref = options.sampleRatePref ?? getStoredSampleRatePref();
    const sampleRate =
        options.sampleRate ?? resolveExportSampleRate(sampleRatePref, options.liveSampleRate);

    const timeline = resolveSongTimeline(
        input.songStructure,
        input.trackStorage,
        input.currentPattern,
        useSongMode,
        { stepCount: input.stepCount, trackLengths: input.trackLengths },
        input.arrangement,
    );

    const targetLength = Math.ceil(
        timelineDurationSeconds(timeline.totalSteps, input.tempo) * sampleRate,
    );

    const renderOpts = {
        tempo: input.tempo,
        sampleRate,
        signal,
        engines: input.engines,
    };

    // Mute and solo are honored here: a silenced track is rendered as silence
    // rather than omitted, so the ZIP keeps a stable file set and the master
    // stem (the sum of the dry stems) reflects the mix the user is hearing.
    const isAudible: StemExportMuteSolo =
        input.isTrackAudible ?? ((track) => trackMuteSoloStore.isAudible(track));

    // Note FX (#1345): the same chain the live step handler plays, one pass
    // per track loop — re-anchored at each measure in song mode, as live.
    const songNoteFx = input.noteFx ?? noteFxStore.exportChains();
    const noteFxFor = (track: NoteFxTrack, salt = 0) => {
        const chain = songNoteFx[track];
        if (!chainIsActive(chain)) return undefined;
        const loopLength = trackLoopLength(
            { stepCount: input.stepCount ?? NUM_STEPS, trackLengths: input.trackLengths ?? {} },
            track,
        );
        return {
            chain,
            loopLength,
            passStarts: useSongMode ? measurePassStarts(timeline.measureStepCounts, loopLength) : undefined,
            salt,
            lookup: noteFxLaneLookup(track),
        };
    };

    // Automation lanes (#1384): resolved onto the timeline exactly as the live
    // scheduler plays them, measure by measure — clip lanes (#1494) layered
    // over the song lanes on the steps their clips cover.
    const automationLanes = input.automationLanes
        ?? (automationStore.getState().playbackEnabled ? automationStore.exportLanes() : []);
    const laneTimeline = {
        totalSteps: timeline.totalSteps,
        stepCount: input.stepCount ?? NUM_STEPS,
        songMode: useSongMode,
        arrangement: useSongMode ? input.arrangement : undefined,
    };
    const stepSeconds = timelineDurationSeconds(timeline.totalSteps, input.tempo) / Math.max(1, timeline.totalSteps);
    // The mixer (#1796): each track goes through its strip before it is summed.
    const mixer = new OfflineMixer({
        mixer: mixerStore.getSnapshot(),
        lanes: automationLanes,
        timeline: laneTimeline,
        stepSeconds,
        sampleRate,
        reverbType: transportMixStore.getSnapshot().reverbType,
        sends: masterChain === 'live-patch',
    });
    const automation = resolveSynthLaneAutomation(
        automationLanes,
        laneTimeline,
        [
            { target: 'synthA', waveform: input.params.synthA.waveform ?? '', patch: input.params.synthA, sequence: timeline.sequences.partA },
            { target: 'synthB', waveform: input.params.synthB.waveform ?? '', patch: input.params.synthB, sequence: timeline.sequences.partB },
            { target: 'bass2', waveform: input.params.bass2.waveform ?? '', patch: input.params.bass2, sequence: timeline.sequences.bass2 },
        ],
        // Master PCF lanes play in the master stem's live-patch bounce only.
        { masterPcf: masterChain === 'live-patch' },
    );

    // The 303 parts render through the voice they selected where its offline
    // engine can play them; the rest keep the generic synth, with the reason
    // in `report.voices303` (stemExport303.ts).
    const stem303 = createStem303Renderer({
        tempo: input.tempo,
        sampleRate,
        signal,
        lanes: automationLanes,
        laneTimeline,
    });
    const renderSynthStem = (
        track: Stem303Track,
        part: SynthParams | Bass2Params,
        synth: SynthParams,
        target: 'synthA' | 'synthB' | 'bass2',
    ) => {
        const sequence = timeline.sequences[track];
        const noteFx = noteFxFor(track);
        return stem303.render({
            track,
            params: part,
            sequence,
            noteFxActive: noteFx !== undefined,
            generic: () => renderSynthPattern(synth, { ...renderOpts, sequence, noteFx, automation: automation.byTarget[target] }),
        }).then((buffer) => mixer.apply(track, buffer));
    };

    const stems = new Map<StemId, AudioBuffer>();
    /** Stretch banks the offline vocal host could not render: no stem, never dry. */
    const vocalUnsupported = new Map<number, string>();
    // Audio tracks (#1629): one stem each, rendered up front, summed before the master.
    const audio = useSongMode && input.arrangement
        ? await renderAudioTrackStems({
            arrangement: input.arrangement, audio: input.audioTracks ?? audioTrackStore.getSnapshot(),
            tempo: input.tempo, sampleRate, frames: targetLength,
            isAudible: (track) => trackMuteSoloStore.isAudible(track),
        })
        : { stems: [], missingMedia: [] };
    const renderOrder = [
        ...STEM_RENDER_ORDER.slice(0, -1),
        ...audio.stems.map((stem) => ({ id: stem.id as StemId, label: `Rendering ${stem.id}…` })),
        ...STEM_RENDER_ORDER.slice(-1),
    ];
    const totalStages = renderOrder.length;

    // The dry master is built as the stems arrive (#1341): each audible stem
    // is streamed into the bus right after it renders, so the C++ sum runs in
    // the worker while the next stem renders. Silenced stems add nothing —
    // they are zeros, and x + 0 is x. Summation order is STEM_RENDER_ORDER,
    // as before, so the JS path is bit-identical to the old main-thread loop.
    const ownsBus = !options.mixBus;
    const bus = options.mixBus ?? (await createMixBus());
    const masterMix = bus.begin(targetLength, 2);
    let dryMaster: { engine: MixBusEngine; peaks: number[] } | null = null;

    try {
        for (let stage = 0; stage < renderOrder.length; stage++) {
            throwIfAborted(signal);
            const { id, label } = renderOrder[stage];
            onProgress?.(stage / totalStages, label);

            let buffer: AudioBuffer;
            /** Rendered (not a silent placeholder) — only these feed the master. */
            let audible = false;

            switch (id) {
                case 'partA':
                    audible = isAudible('partA');
                    buffer = audible
                        ? await renderSynthStem('partA', input.params.synthA, input.params.synthA, 'synthA')
                        : silentBuffer(targetLength, sampleRate);
                    break;
                case 'partB':
                    audible = isAudible('partB');
                    buffer = audible
                        ? await renderSynthStem('partB', input.params.synthB, input.params.synthB, 'synthB')
                        : silentBuffer(targetLength, sampleRate);
                    break;
                case 'bass2':
                    audible = isAudible('bass2');
                    buffer = audible
                        ? await renderSynthStem('bass2', input.params.bass2, bass2ToSynthParams(input.params.bass2), 'bass2')
                        : silentBuffer(targetLength, sampleRate);
                    break;
                case 'drums': {
                    // The drum stem mixes four tracks, so each is gated on its own.
                    const drumMix = bus.begin(targetLength, 2);
                    try {
                        const drums = [
                            ['kick', input.params.kick],
                            ['snare', input.params.snare],
                            ['closedHat', input.params.closedHat],
                            ['openHat', input.params.openHat],
                        ] as const;
                        for (const [track, params] of drums) {
                            if (!isAudible(track)) continue;
                            const rendered = await mixer.apply(track, await renderDrumPattern(track, params, {
                                ...renderOpts,
                                sequence: timeline.sequences[track],
                            }));
                            drumMix.add(bufferChannels(rendered));
                            audible = true;
                            throwIfAborted(signal);
                        }
                        buffer = channelsToBuffer((await drumMix.finish()).channels, targetLength, sampleRate);
                    } finally {
                        drumMix.discard();
                    }
                    break;
                }
                default:
                    if (id.startsWith('sampler-bank-')) {
                        const bankIndex = Number(id.replace('sampler-bank-', '')) - 1;
                        audible = isAudible('sampler');
                        const bankStem = audible
                            ? await renderSamplerBankStem({
                                  bankIndex,
                                  sequence: timeline.sequences.sampler[bankIndex],
                                  sampleBuffer: input.sampleBuffers?.[bankIndex] ?? null,
                                  params: input.params.sampler[bankIndex],
                                  tempo: input.tempo,
                                  sampleRate,
                                  signal,
                                  noteFx: noteFxFor('sampler', bankIndex),
                                  vocal: input.vocal,
                              })
                            : { kind: 'rendered' as const, buffer: silentBuffer(targetLength, sampleRate) };
                        if (bankStem.kind === 'unsupported') {
                            vocalUnsupported.set(bankIndex, bankStem.reason);
                            continue;
                        }
                        if ('notRendered' in bankStem) automation.report.notRendered.push(...(bankStem.notRendered ?? []));
                        buffer = audible ? await mixer.apply('sampler', bankStem.buffer) : bankStem.buffer;
                    } else if (id.startsWith('audio-')) {
                        const stem = audio.stems.find((a) => a.id === id);
                        audible = stem?.audible ?? false;
                        buffer = channelsToBuffer(stem?.channels ?? [], targetLength, sampleRate);
                        if (stem?.audible) buffer = await mixer.apply(stem.id, buffer);
                    } else {
                        const mixed = await masterMix.finish();
                        dryMaster = { engine: mixed.engine, peaks: mixed.peaks };
                        buffer = channelsToBuffer(mixed.channels, targetLength, sampleRate);
                    }
                    break;
            }

            const aligned = alignBufferLength(buffer, targetLength, sampleRate);
            stems.set(id, aligned);
            if (audible) masterMix.add(bufferChannels(aligned));
        }
    } finally {
        masterMix.discard();
        if (ownsBus) bus.dispose();
    }

    // A part that went through the 303 engine played its own lanes, not the pattern renderer's.
    automation.report = mixer.withLanes(mergeRoutedAutomation(automation.report, stem303.automation));

    const mixBusReport: StemMixBusReport = {
        engine: dryMaster?.engine ?? bus.status().engine,
        reason: bus.status().reason,
        dryMasterPeaks: dryMaster?.peaks ?? [],
    };

    throwIfAborted(signal);

    // The master stem is the only stem that is allowed to be wet: bounce the dry
    // sum through the live patch bay so master FX and the loudness stage are the
    // ones the user was monitoring with. Falling back is never silent — the
    // routing field in metadata.json says which path produced the file.
    let routing: string = 'dry-exclusive';
    let routingNote =
        'Master stem is the sample-sum of all dry stems without master reverb, saturation, or pan. '
        + 'No limiter: a mix hotter than full scale clips when it is encoded.';
    let offlineGraph: OfflineGraphReport | null = null;
    let fallbackReason: string | null = null;
    // A bounced (or fallback) master always holds the ceiling, even when the
    // live limiter is bypassed or monitor-only; only an explicit dry-exclusive
    // master is left unlimited.
    const exportLimiter = resolveExportLimiter(options.loudness?.ceilingDbtp);

    const drySum = stems.get('master');
    if (masterChain === 'live-patch') {
        onProgress?.(0.9, 'Bouncing master through the live patch…');
        try {
            if (!drySum) throw new Error('no master stem to bounce');
            const pcfSettings = input.pcfSettings !== undefined
                ? input.pcfSettings
                : (getMasterPcf()?.settings ?? null);
            const bounced = await bounceBuffersThroughOfflineGraph({
                buffers: [drySum],
                busBuffers: mixer.busBuffers(),
                durationSeconds: targetLength / sampleRate,
                sampleRate,
                sampleRatePref,
                liveSampleRate: options.liveSampleRate ?? null,
                loudness: { settings: exportLimiter },
                masterPcf: {
                    // Steps on the same clock the render length is cut from.
                    timeline: resolveMasterPcfTimeline(automationLanes, laneTimeline, stepSeconds),
                    settings: pcfSettings,
                    tempo: input.tempo,
                },
            });
            if (bounced.report.masterPcf !== 'rendered') {
                automation.report = withMasterPcfNotRendered(automation.report, PCF_UNAVAILABLE_SKIP_REASON);
            }
            stems.set('master', alignBufferLength(bounced.buffer, targetLength, sampleRate));
            offlineGraph = bounced.report;
            routing = 'live-patch';
            routingNote =
                'Master stem rendered through the live patch bay (master FX chain + loudness stage); '
                + 'the per-track stems carry their mixer strips and no master FX.';
        } catch (error) {
            if (signal?.aborted) throw error;
            routing = 'dry-exclusive-fallback';
            automation.report = mixer.withoutSends(withMasterPcfNotRendered(automation.report, PCF_DRY_MASTER_SKIP_REASON));
            fallbackReason = error instanceof Error ? error.message : String(error);
            routingNote =
                'Live-patch master bounce failed, so the master stem is the dry sum: ' + fallbackReason;
        }
    }

    throwIfAborted(signal);

    // Ceiling guard: measure what the bounce (or the fallback dry sum) actually
    // delivered at the 8× true-peak factor, and bring it under the ceiling
    // before anything is normalised or encoded. The WAV below is written from
    // these post-limiter samples, never from the sum that came in.
    let ceilingAction: MasterCeilingAction = 'unlimited';
    let incoming: MasterPeakReading | null = null;
    const bouncedMaster = stems.get('master');
    if (bouncedMaster && masterChain === 'live-patch') {
        const guard = enforceMasterCeiling(bufferChannels(bouncedMaster), sampleRate, {
            limiter: exportLimiter,
            alreadyLimited: offlineGraph?.loudness?.limited === true,
        });
        ceilingAction = guard.action;
        incoming = guard.before;
    }

    throwIfAborted(signal);

    // Measure (and optionally normalise) the master stem with the same DSP the
    // real-time master bus runs, so the exported file and the live meters agree.
    const masterStem = stems.get('master');
    let masterLoudness: LoudnessReport | NormalizeResult | null = null;
    if (masterStem) {
        const channels = bufferChannels(masterStem);
        const target = options.loudness?.normalizeTo;
        masterLoudness =
            target === undefined
                ? analyzeLoudness(channels, sampleRate, options.loudness?.truePeakFactor ?? 8)
                : normalizeToTarget(channels, sampleRate, target, {
                      ceilingDbtp: exportLimiter.ceilingDbtp,
                  });
    }

    // A dual-mono sum is a mono file: left and right within one LSB of the
    // chosen depth carry one channel of information, so it is labelled as one.
    let masterChannelCount: 1 | 2 = 2;
    let dualMono = false;
    let encodedMaster: MasterPeakReading | null = null;
    const finalMaster = stems.get('master');
    if (finalMaster) {
        const channels = bufferChannels(finalMaster);
        incoming ??= measureMasterPeak(channels, sampleRate);
        dualMono = isDualMono(channels, bitDepth);
        const encodable = dualMono
            ? channelsToBuffer([sumToMono(channels)], finalMaster.length, sampleRate)
            : finalMaster;
        if (dualMono) stems.set('master', encodable);
        masterChannelCount = dualMono ? 1 : 2;
        encodedMaster = measureMasterPeak(
            dualMono ? [encodable.getChannelData(0)] : channels,
            sampleRate,
        );
        // `normalizeTo` ran its own limiter over a dry master too.
        if (masterChain === 'dry-exclusive' && options.loudness?.normalizeTo !== undefined) {
            ceilingAction = 'limited';
        }
    }
    const masterCeiling = ceilingAction === 'unlimited'
        ? null
        : exportLimiter.ceilingDbtp;
    const masterReport: MasterStemReport | null = encodedMaster && incoming
        ? {
              channels: masterChannelCount,
              dualMono,
              ceilingDbtp: masterCeiling,
              ceilingAction,
              incoming,
              encoded: encodedMaster,
          }
        : null;

    if (!masterReport) throw new Error('stem export produced no master stem');

    if (routing === 'dry-exclusive-fallback' && fallbackReason !== null) {
        routingNote = describeDryFallback(fallbackReason, masterReport);
    } else if (routing === 'live-patch' && masterReport.ceilingDbtp !== null) {
        routingNote += ` Held to ${formatTruePeak(masterReport.ceilingDbtp)}: measured `
            + `${formatTruePeak(masterReport.encoded.truePeakDbtp)} in the file.`;
    }

    if (finalMaster && drySum) options.onMaster?.(stems.get('master') ?? finalMaster, drySum);
    onProgress?.(0.95, 'Encoding WAV files…');

    const wavOptions = { sampleRate, bitDepth };
    const zipEntries: { path: string; data: Uint8Array }[] = [];

    for (const [id, buffer] of options.onMaster ? [] : stems) {
        throwIfAborted(signal);
        const wavBlob = await audioBufferToWav(buffer, wavOptions);
        const wavBytes = new Uint8Array(await wavBlob.arrayBuffer());
        zipEntries.push({ path: stemFileName(id), data: wavBytes });
    }

    const vocalOffline = isAudible('sampler')
        ? describeOfflineVocalSupport({
              sampler: input.params.sampler,
              sequences: timeline.sequences.sampler,
              harmonizerActive: input.harmonizerActive,
              unsupported: vocalUnsupported,
              noteFxBanks: new Set(input.params.sampler.flatMap((_, bank) => (noteFxFor('sampler', bank) ? [bank] : []))),
          })
        : [];

    const metadata = {
        tempo: input.tempo,
        loudness: masterLoudness,
        /** Channels, ceiling and measured true peak of `master.wav` (see `MasterStemReport`). */
        master: masterReport,
        measureCount: timeline.measureCount,
        totalSteps: timeline.totalSteps,
        sampleRate,
        sampleRatePref,
        liveSampleRate: options.liveSampleRate ?? null,
        bitDepth,
        routing,
        routingNote,
        /**
         * Patch, rate and per-slot WAM2 offline support of the master bounce.
         * Null for a dry-exclusive export, which never builds an offline graph.
         */
        offlineGraph,
        /** Sampler banks the bounce does not match, and stretch banks left out (#1273). */
        vocalOffline,
        /** Engine that summed the dry stems (#1341) and the dry master's sample peaks. */
        mixBus: mixBusReport,
        /** Automation lanes the stems play, and the routed ones they cannot (#1384). */
        automation: automation.report,
        /** How each 303 part was rendered: through its voice, or the generic synth and why. */
        voices303: stem303.reports,
        stems: Array.from(stems.keys()),
        /** Channel count each stem WAV was written with. */
        stemChannels: Object.fromEntries(
            Array.from(stems, ([id, buffer]) => [id, id === 'master' ? masterReport.channels : buffer.numberOfChannels]),
        ),
        /** Media the audio tracks use that this browser's media store lacks (silent in the stems). */
        ...(audio.missingMedia.length ? { missingMedia: audio.missingMedia } : {}),
        silencedTracks: (
            ['partA', 'partB', 'bass2', 'kick', 'snare', 'closedHat', 'openHat', 'sampler'] as TrackKey[]
        ).filter((t) => !isAudible(t)),
    };

    zipEntries.push({
        path: 'metadata.json',
        data: new TextEncoder().encode(JSON.stringify(metadata, null, 2)),
    });

    const report: StemExportReport = {
        sampleRate,
        sampleRatePref,
        bitDepth,
        routing,
        routingNote,
        offlineGraph,
        vocalOffline,
        mixBus: mixBusReport,
        automation: automation.report,
        master: masterReport,
        voices303: stem303.reports,
    };
    options.onReport?.(report);

    throwIfAborted(signal);
    return { entries: zipEntries, report };
}

/** Renders the stems (see `renderStemFiles`) and returns them as a ZIP blob. */
export async function exportStemsToZip(
    input: StemExportInput,
    options: StemExportOptions = {},
): Promise<Blob> {
    const { entries } = await renderStemFiles(input, options);
    options.onProgress?.(1, 'Creating ZIP…');
    return createZipBlob(entries);
}

export { downloadBlob };

/**
 * True when the user should hear about the master before it downloads: the
 * live-patch bounce fell back to the dry sum, or the file still reads over its
 * ceiling. A deliberate dry-exclusive master does not interrupt anyone.
 */
export function masterNeedsAnnouncement(report: StemExportReport): boolean {
    if (report.routing === 'dry-exclusive-fallback') return true;
    const { ceilingDbtp, encoded } = report.master;
    return ceilingDbtp !== null && encoded.truePeakDbtp > ceilingDbtp + 0.05;
}

export async function exportStemsDownload(
    input: StemExportInput,
    options: StemExportOptions = {},
    filename = 'hyphon-stems.zip',
): Promise<void> {
    // Render first, ask second, download last: nothing reaches the user's disk
    // until they have seen what the master is.
    let rendered: StemExportReport | null = null;
    const { beforeDownload, ...renderOptions } = options;
    const zip = await exportStemsToZip(input, {
        ...renderOptions,
        onReport: (report) => {
            rendered = report;
            options.onReport?.(report);
        },
    });
    if (beforeDownload && rendered && !(await beforeDownload(rendered))) {
        throw new DOMException('Export cancelled', 'AbortError');
    }
    downloadBlob(zip, filename);
}

export { measureMasterStemDeviation } from './stemExportMath';
