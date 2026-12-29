/**
 * Audible preview of an AI song, before it is imported (#1233).
 *
 * This is a *consumer* of `compileOfflineGraph`, not a second engine: the AI
 * modal renders the first N bars through the same offline patch bay, at the
 * same sample rate and through the same master loudness stage that freeze and
 * stem export use. If it sounds right here it bounces the same way.
 *
 * What cannot be previewed is stated, never faked: a sampler bank whose audio
 * is TTS or a URL has nothing to render before import, so the slot is reported
 * as skipped with a reason instead of being quietly dropped from the mix.
 */

import { uniformStepTiming } from '../arrangement/stepTiming';
import {
    convertAISong,
    type AIImportErrorDetails,
    type AISongData,
} from '../importers/ai-song';
import type { Bass2Params, Pattern, PartSequence, SavedSongData, SynthParams } from '../types';
import {
    bass2ToSynthParams,
    renderDrumPattern,
    renderSynthPattern,
    type PatternRenderEngines,
} from './patternRenderer';
import { resolveSongMeter, transportGrid } from './songMeter';
import { keepAwakeWhile } from './screenWakeLock';
import { resolveArrangementTimeline, stepDurationSeconds } from './songTimeline';
import {
    bounceBuffersThroughOfflineGraph,
    type OfflineGraphReport,
} from '../audio/offline/compileOfflineGraph';
import { resolveExportSampleRate, type SampleRatePref } from './audioContextPolicy';
import {
    PCF_UNAVAILABLE_SKIP_REASON,
    resolveMasterPcfTimeline,
    resolveSynthLaneAutomation,
    withMasterPcfNotRendered,
    type OfflineAutomationReport,
} from '../audio/offline/offlineLaneAutomation';
import { pcfFilterToPcfSettings } from '../importers/rbs/applyImportedEngineState';
import type { Open303LaneTarget } from '../audio/automation/laneResolver';
import { NUM_STEPS } from '../constants';
import { layLocks } from '../sequencer/paramLocks/locks';
import { OfflineMixer } from '../audio/mixer/renderStrip';
import { withModulation } from '../audio/modulation/offline';
import { isChannelAudible, normalizeMixer } from '../audio/mixer/model';
import { transportMixStore } from '../stores/transportMixStore';
import type { MixTrackKey } from '../types';
import { primaryAITracks } from '../importers/ai-song/songBlock';
import { createStem303Renderer, mergeRoutedAutomation, type Stem303Track } from './stemExport303';
import type { Stem303PartReport } from './stemExportTypes';

/** Steps in one bar of the 32-step (two-bar) pattern grid. */
export const STEPS_PER_BAR = 16;

/** Default preview length. Long enough to hear the groove, short to render. */
export const DEFAULT_PREVIEW_BARS = 2;

export type PreviewSlotStatus = 'rendered' | 'silent' | 'skipped';

export type PreviewSkipReason =
    | 'no-notes'
    | 'muted'
    | 'tts-not-rendered'
    | 'sample-not-loaded'
    | 'render-failed';

export interface AISongPreviewSlot {
    /** Track or sampler bank this row is about. */
    slot: string;
    status: PreviewSlotStatus;
    reason?: PreviewSkipReason;
    detail?: string;
}

export interface AISongPreviewResult {
    buffer: AudioBuffer;
    bars: number;
    sampleRate: number;
    tempo: number;
    /** One row per track / sampler bank — the "skip loudly" report. */
    slots: AISongPreviewSlot[];
    /** Patch, rate and WAM2 offline support of the graph it rendered through. */
    graph: OfflineGraphReport;
    /** Song automation lanes the preview plays, and the ones it cannot (#1384). */
    automation: OfflineAutomationReport;
    /**
     * How each 303 part was voiced: through its selected voice, as the stem
     * export renders it (`stemExport303.ts`), or the generic synth and why.
     */
    voices303: Stem303PartReport[];
}

export interface AISongPreviewOptions {
    bars?: number;
    engines?: PatternRenderEngines;
    sampleRatePref?: SampleRatePref;
    /** `AudioContext.sampleRate` of the running engine, for the `native` pref. */
    liveSampleRate?: number | null;
    signal?: AbortSignal;
}

export class AISongPreviewError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AISongPreviewError';
    }
}

/** First `steps` of a sequence, padded so every track renders the same length. */
function takeSteps(sequence: PartSequence | undefined, steps: number): PartSequence {
    const source = sequence?.steps ?? [];
    const out: PartSequence['steps'] = Array.from({ length: steps }, () => null);
    for (let i = 0; i < Math.min(steps, source.length); i += 1) out[i] = source[i] ?? null;
    const locks = layLocks(sequence, steps, (i) => i);
    return locks ? { steps: out, locks } : { steps: out };
}

function hasNotes(sequence: PartSequence): boolean {
    return sequence.steps.some((step) => step !== null);
}

/** Flatten the import error union into one line the modal can show. */
function describeImportError(error: AIImportErrorDetails | undefined): string {
    if (!error) return 'conversion failed';
    switch (error.type) {
        case 'VALIDATION_ERROR':
            return `${error.field}: ${error.message}`;
        case 'UNSUPPORTED_VERSION':
            return `unsupported song version ${error.version}`;
        case 'CONVERSION_ERROR':
            return `${error.track}: ${error.details}`;
        case 'INVALID_NOTE':
            return `invalid note ${error.note} on ${error.track}`;
        case 'STORAGE_ERROR':
            return error.message;
    }
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new DOMException('Preview cancelled', 'AbortError');
}

/**
 * Render the first bars of an AI song to an audible buffer.
 *
 * Synth and drum tracks render through the shared pattern renderers, then the
 * whole mix is bounced through the live patch bay. Sampler banks are reported,
 * not rendered: their audio does not exist until the song is imported and the
 * TTS / sample fetch has run.
 */
export async function renderAISongPreview(
    data: AISongData,
    options: AISongPreviewOptions = {},
): Promise<AISongPreviewResult> {
    const converted = convertAISong(data);
    if (!converted.success || !converted.song) {
        const detail = converted.success
            ? 'no song produced'
            : describeImportError(converted.error);
        throw new AISongPreviewError(`Cannot preview this song: ${detail}`);
    }

    return renderSongPreview(converted.song, options, primaryAITracks(data).sampler ?? []);
}

/** A sampler bank the preview cannot render, with where its audio comes from. */
export interface PreviewSamplerBank {
    bankIndex: number;
    ttsText?: string;
    sampleUrl?: string;
}

/**
 * Render the first bars of a converted song. A song that carries an
 * arrangement with clips is previewed off the linear timeline — gaps,
 * one-shot tails and clip-local lanes (#1494) included — exactly as live
 * playback and stem export walk it. Otherwise the primary pattern loops.
 */
export function renderSongPreview(
    song: SavedSongData,
    options: AISongPreviewOptions = {},
    samplerBanks: readonly PreviewSamplerBank[] = [],
): Promise<AISongPreviewResult> {
    return keepAwakeWhile(() => renderPreview(song, options, samplerBanks));
}

async function renderPreview(
    song: SavedSongData,
    options: AISongPreviewOptions,
    samplerBanks: readonly PreviewSamplerBank[],
): Promise<AISongPreviewResult> {
    const pattern: Pattern = song.pattern;
    const tempo = song.tempo;
    const bars = Math.max(1, options.bars ?? DEFAULT_PREVIEW_BARS);
    const steps = bars * STEPS_PER_BAR;
    const durationSeconds = steps * stepDurationSeconds(tempo);

    const slots: AISongPreviewSlot[] = [];
    const buffers: AudioBuffer[] = [];
    const renderOpts = { tempo, signal: options.signal, engines: options.engines };

    // Resolve the rate up front and hand the same number to every per-track
    // render and to the bounce: a preview that resampled between the two would
    // not be the thing the export produces.
    const sampleRate = resolveExportSampleRate(options.sampleRatePref, options.liveSampleRate);

    const renderTrack = async (
        slot: string,
        channel: MixTrackKey,
        sequence: PartSequence,
        render: () => Promise<AudioBuffer>,
    ): Promise<void> => {
        throwIfAborted(options.signal);
        if (!hasNotes(sequence)) {
            slots.push({ slot, status: 'silent', reason: 'no-notes' });
            return;
        }
        if (!isChannelAudible(songMixer, channel)) {
            slots.push({ slot, status: 'silent', reason: 'muted' });
            return;
        }
        try {
            buffers.push(await mixer.apply(channel, await render()));
            slots.push({ slot, status: 'rendered' });
        } catch (error) {
            if (options.signal?.aborted) throw error;
            slots.push({
                slot,
                status: 'skipped',
                reason: 'render-failed',
                detail: error instanceof Error ? error.message : String(error),
            });
        }
    };

    const arrangement = song.arrangement?.clips.length ? song.arrangement : undefined;
    const timeline = arrangement
        ? resolveArrangementTimeline(arrangement, song.trackStorage as Parameters<typeof resolveArrangementTimeline>[1], {
            stepCount: song.stepCount,
            trackLengths: song.trackLengths,
        })
        : null;
    const source = (track: 'partA' | 'partB' | 'bass2' | 'kick' | 'snare' | 'closedHat' | 'openHat') =>
        takeSteps(timeline ? timeline.sequences[track] : pattern[track], steps);

    const synthTracks: Array<{
        slot: Open303LaneTarget;
        track: Stem303Track;
        sequence: PartSequence;
        params: SynthParams;
        /** What the 303 route reads: the part's own params (BASS 2's are not SynthParams). */
        part: SynthParams | Bass2Params;
        waveform: string;
    }> = [
        { slot: 'synthA', track: 'partA', sequence: source('partA'), params: song.params.synthA, part: song.params.synthA, waveform: song.params.synthA.waveform },
        { slot: 'synthB', track: 'partB', sequence: source('partB'), params: song.params.synthB, part: song.params.synthB, waveform: song.params.synthB.waveform },
    ];
    // bass2 is optional on a saved song: a preview of a song without it plays
    // the other tracks rather than failing.
    if (song.params.bass2) {
        synthTracks.push({
            slot: 'bass2',
            track: 'bass2',
            sequence: source('bass2'),
            params: bass2ToSynthParams(song.params.bass2),
            part: song.params.bass2,
            waveform: song.params.bass2.waveform,
        });
    }

    // The song's automation lanes, as live playback plays them: pattern mode,
    // or the linear player with clip lanes over the song lanes.
    const songMixer = normalizeMixer(song.mixer);
    const timing = uniformStepTiming(stepDurationSeconds(tempo), tempo);
    const pcfSettings = song.pcfFilter ? pcfFilterToPcfSettings(song.pcfFilter) : null;
    // Envelope followers stay at rest: the preview renders no track ahead of the others.
    const laneTimeline = withModulation(
        { totalSteps: steps, stepCount: song.stepCount ?? NUM_STEPS, songMode: !!arrangement, arrangement },
        {
            modulation: song.modulation,
            timing,
            stepsPerBar: transportGrid(resolveSongMeter(song)).stepsPerBar,
            noteOn: (track, step) => track !== 'sampler' && !!source(track).steps[step],
            patch: (target) => song.params[target],
            mixer: songMixer,
            pcf: pcfSettings,
        },
    );
    const mixer = new OfflineMixer({
        mixer: songMixer,
        lanes: song.automationLanes ?? [],
        timeline: laneTimeline,
        timing,
        sampleRate,
        reverbType: transportMixStore.getSnapshot().reverbType,
        sends: true,
    });
    const automation = resolveSynthLaneAutomation(
        song.automationLanes ?? [],
        laneTimeline,
        synthTracks.map((track) => ({ target: track.slot, waveform: track.waveform, patch: track.part, sequence: track.sequence })),
        // The preview bounces through the master chain, PCF stage included.
        { masterPcf: true },
    );

    // 303 parts sound through their selected voice, exactly as the stem / WAV
    // export renders them (#1773); anything else keeps the generic synth.
    const stem303 = createStem303Renderer({
        tempo,
        sampleRate,
        signal: options.signal,
        lanes: song.automationLanes ?? [],
        laneTimeline,
    });
    for (const track of synthTracks) {
        await renderTrack(track.slot, track.track, track.sequence, () =>
            stem303.render({
                track: track.track,
                params: track.part,
                sequence: track.sequence,
                noteFxActive: false, // the preview plays no note FX
                generic: () => renderSynthPattern(track.params, {
                    ...renderOpts,
                    sequence: track.sequence,
                    sampleRate,
                    automation: automation.byTarget[track.slot],
                }),
            }),
        );
    }
    automation.report = mixer.withLanes(mergeRoutedAutomation(automation.report, stem303.automation));

    const drumTracks = ['kick', 'snare', 'closedHat', 'openHat'] as const;
    for (const drum of drumTracks) {
        const sequence = source(drum);
        await renderTrack(drum, drum, sequence, () =>
            renderDrumPattern(drum, song.params[drum], {
                ...renderOpts,
                sequence,
                sampleRate,
            }),
        );
    }

    for (const bank of samplerBanks) {
        const source = bank.ttsText
            ? ('tts-not-rendered' as const)
            : ('sample-not-loaded' as const);
        slots.push({
            slot: `sampler-bank-${bank.bankIndex + 1}`,
            status: 'skipped',
            reason: source,
            detail: bank.ttsText
                ? `"${bank.ttsText}" is synthesised on import — not available in preview`
                : `${bank.sampleUrl ?? 'sample'} is loaded on import — not available in preview`,
        });
    }

    throwIfAborted(options.signal);

    const bounced = await bounceBuffersThroughOfflineGraph({
        buffers,
        busBuffers: mixer.busBuffers(),
        durationSeconds,
        sampleRate,
        sampleRatePref: options.sampleRatePref,
        liveSampleRate: options.liveSampleRate ?? null,
        masterPcf: {
            timeline: resolveMasterPcfTimeline(song.automationLanes ?? [], laneTimeline, timing),
            settings: pcfSettings,
            tempo,
        },
    });
    const automationReport = bounced.report.masterPcf === 'rendered'
        ? automation.report
        : withMasterPcfNotRendered(automation.report, PCF_UNAVAILABLE_SKIP_REASON);

    return {
        buffer: bounced.buffer,
        bars,
        sampleRate,
        tempo,
        slots,
        graph: bounced.report,
        automation: automationReport,
        voices303: stem303.reports,
    };
}

/** One-line summary of what the preview could not play, or null when all clear. */
export function summarizePreviewSkips(result: AISongPreviewResult): string | null {
    const skipped = result.slots.filter((slot) => slot.status === 'skipped');
    const bypassed = result.graph.slots.filter((slot) => slot.status === 'bypassed');
    const lanes = result.automation.notRendered;
    if (skipped.length === 0 && bypassed.length === 0 && lanes.length === 0) return null;

    const parts: string[] = [];
    if (skipped.length > 0) {
        parts.push(`${skipped.length} slot${skipped.length === 1 ? '' : 's'} not rendered`);
    }
    if (bypassed.length > 0) {
        parts.push(
            `${bypassed.length} WAM2 insert${bypassed.length === 1 ? '' : 's'} unsupported offline`,
        );
    }
    if (lanes.length > 0) {
        parts.push(`${lanes.length} automation lane${lanes.length === 1 ? '' : 's'} not rendered`);
    }
    return parts.join(' · ');
}
