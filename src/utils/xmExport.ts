// XM export: renders each instrument to a sample and builds the `.xm` module.
// The sample DSP and its WASM bridge live in xmSampleDsp.ts.

import { log } from '@/utils/log';
import {
    createModule, createInstrument, createSample, addSampleToInstrument,
    XMWriter, LoopType
} from './xm_save_lib/index';
import type { Arrangement, PartSequence, Pattern, SynthParams, Bass2Params, KickParams, SnareParams, HatParams, SamplerParams, TrackKey } from '../types';
import { renderSynthToBuffer, renderDrumToBuffer, type RenderSynthEngines } from './renderAudio';
import { render303XmOneShot } from './xm303OneShot';
import type { Stem303Track } from './stemExport303';
import type { Stem303PartReport } from './stemExportTypes';
import { resolveExportSampleRate, type SampleRatePref } from './audioContextPolicy';
import type { TrackLengths } from './songMeter';
import {
    XM_CHANNEL_COUNT, XM_SAMPLER_BANK_COUNT,
    buildXmSongPatterns, formatTruncationMessage,
    type XmTruncationReport
} from './xmPatternFill';
import {
    calculateXMPitchParams, findSamplerLoopPoints, findSynthLoopPoints, getPeak,
    initXmExportWasm, normalizeAndConvertTo16Bit, SAMPLER_LOOP_DURATION_THRESHOLD,
} from './xmSampleDsp';

export { floatTo16BitPCM, initXmExportWasm, isXmExportWasmReady } from './xmSampleDsp';

/** Base render duration for synths (in seconds) for steady-state detection */
const SYNTH_RENDER_BASE_DURATION = 1.0;
/** Safety multiplier for attack+decay time when calculating synth render duration */
const SYNTH_RENDER_AD_MULTIPLIER = 2.0;

// Helper to download blob
const downloadBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
};

/** Optional knobs for an XM export; everything here has a policy default. */
export interface XmExportOptions {
    /** User sample-rate policy (#1136); `native` uses `liveSampleRate`. */
    sampleRatePref?: SampleRatePref;
    /** `AudioContext.sampleRate` of the running engine, when there is one. */
    liveSampleRate?: number | null;
    /** Song pattern length: rows per XM pattern. Absent = `XM_PATTERN_ROWS` (32). */
    stepCount?: number;
    /** Per-track loop lengths, tiled into each pattern like live playback. */
    trackLengths?: TrackLengths;
    /** Linear arrangement (#1494): with clips, the module walks its timeline. */
    arrangement?: Arrangement;
}

/** Outcome of an XM export. The file is always written; `truncationMessage` is
 *  non-null only when the module could not hold everything the song contained. */
export interface XmExportResult {
    truncation: XmTruncationReport;
    /** Ready-to-display summary of what was dropped, or null if nothing was. */
    truncationMessage: string | null;
    /** One row per 303 instrument: its selected voice, or why it kept the generic one-shot. */
    voices303: Stem303PartReport[];
}

/**
 * Project the TB-303 bass2 parameters onto the SynthParams shape that
 * renderSynthToBuffer consumes. The '303-saw'/'303-sqr' waveforms take the same
 * oscillator + lowpass path partA/partB use when set to a 303 voice.
 *
 * The envelope is a fixed one-shot pluck: near-instant attack, decay to silence,
 * which is what the 303 VCA does and what the exported sample needs to be.
 */
const bass2ToSynthParams = (p: Bass2Params): SynthParams => ({
    waveform: p.waveform,
    pitch: p.pitch,
    filterCutoff: p.cutoff,
    filterResonance: p.resonance,
    filterMode: p.filterMode,
    drive: p.drive,
    attack: 0.003,
    decay: p.decay,
    sustain: 0,
    release: 0.01,
    length: p.decay,
    volume: p.volume,
    pan: p.pan,
    delayTime: 0,
    delayFeedback: 0,
    delayMix: 0,
    engine303: p.engine303,
    model303: p.model303,
    model303Extra: p.model303Extra,
});

interface SynthSampleContext {
    tempo: number;
    sampleRate: number;
    engines?: RenderSynthEngines;
    voices303: Stem303PartReport[];
}

/**
 * One synth instrument's sample: a one-shot of the part's selected 303 voice
 * when it is a 303 (`render303XmOneShot`), else the generic one-shot of `synth`.
 */
async function renderSynthSample(
    track: Stem303Track, part: SynthParams | Bass2Params, synth: SynthParams, name: string, findLoop: boolean, ctx: SynthSampleContext,
): Promise<ReturnType<typeof createSample>> {
    const { sampleRate } = ctx;
    const duration = Math.max(SYNTH_RENDER_BASE_DURATION, (synth.attack + synth.decay) * SYNTH_RENDER_AD_MULTIPLIER);
    const oneShot = await render303XmOneShot({ track, params: part, durationSeconds: duration, tempo: ctx.tempo, sampleRate });
    if (oneShot.report) ctx.voices303.push(oneShot.report);
    if (oneShot.route === '303-offline') {
        const pitch = calculateXMPitchParams(sampleRate);
        return createSample({
            name, data: normalizeAndConvertTo16Bit(oneShot.samples, -1), volume: 64, loopType: LoopType.None,
            relativeNoteNumber: pitch.relativeNote, fineTune: pitch.fineTune,
        });
    }
    const buf = await renderSynthToBuffer(synth, 'C4', duration, ctx.engines, sampleRate);
    const raw = buf.getChannelData(0);
    const peak = getPeak(raw);
    const pitch = calculateXMPitchParams(buf.sampleRate);
    const loop = findLoop ? findSynthLoopPoints(raw, buf.sampleRate, synth.attack + synth.decay, peak) : { loopStart: 0, loopEnd: 0 };
    const looped = loop.loopEnd > loop.loopStart;
    return createSample({
        name,
        data: normalizeAndConvertTo16Bit(raw, -1, peak),
        volume: 64,
        loopType: looped ? LoopType.Forward : LoopType.None,
        loopStart: loop.loopStart,
        loopLength: looped ? loop.loopEnd - loop.loopStart : 0,
        relativeNoteNumber: pitch.relativeNote,
        fineTune: pitch.fineTune,
    });
}

/** An XM module built in memory, plus what it could not hold. */
export interface XmModuleResult extends XmExportResult {
    /** The `.xm` file. */
    bytes: Uint8Array;
}

type XmExportArgs = [
    songStructure: { [key in TrackKey]: number | null }[],
    trackStorage: Record<TrackKey, (PartSequence | PartSequence[] | null)[]>,
    params: {
        synthA: SynthParams, synthB: SynthParams, bass2: Bass2Params, kick: KickParams, snare: SnareParams, closedHat: HatParams, openHat: HatParams, sampler: SamplerParams
    },
    tempo: number,
    currentPattern?: Pattern,
    engines?: RenderSynthEngines,
    sampleBuffers?: (AudioBuffer | null)[],
    options?: XmExportOptions,
];

/** Download a built module as `song.xm`. */
export const downloadXM = (bytes: Uint8Array): void => {
    downloadBlob(new Blob([bytes as BlobPart], { type: 'audio/xm' }), 'song.xm');
};

/** Export the song as `song.xm` (a browser download). */
export const exportSongToXM = async (...args: XmExportArgs): Promise<XmExportResult> => {
    const { bytes, truncation, truncationMessage, voices303 } = await buildSongXM(...args);
    downloadXM(bytes);
    return { truncation, truncationMessage, voices303 };
};

/** Build the `.xm` file `exportSongToXM` downloads, without downloading it. */
export const buildSongXM = async (
    ...[songStructure, trackStorage, params, tempo, currentPattern, engines, sampleBuffers, options = {}]: XmExportArgs
): Promise<XmModuleResult> => {
    log.debug("Starting XM Export with engines:", engines);

    // One rate for every instrument in the module, resolved from the user
    // sample-rate policy (#1233). XM stores pitch as relative-note/fine-tune
    // derived from the rendered buffer, so any rate round-trips correctly — but
    // the instruments have to agree with each other and with what was heard.
    const sampleRate = resolveExportSampleRate(options.sampleRatePref, options.liveSampleRate);

    // Initialize WASM module for export
    await initXmExportWasm();

    // 1. Create Module
    const mod = createModule({
        moduleName: 'Hyphon Export',
        numberOfChannels: XM_CHANNEL_COUNT,
        defaultTempo: 6,
        defaultBPM: tempo
    });

    // 2. Render and Add Instruments
    // SYNTH A / B, and BASS 2 below: a 303 part is a one-shot of its selected voice.
    const synthCtx: SynthSampleContext = { tempo, sampleRate, engines, voices303: [] };
    const instA = createInstrument('Lead Synth');
    addSampleToInstrument(instA, await renderSynthSample('partA', params.synthA, params.synthA, 'Lead', true, synthCtx));
    mod.instruments.push(instA);

    const instB = createInstrument('Bass Synth');
    addSampleToInstrument(instB, await renderSynthSample('partB', params.synthB, params.synthB, 'Bass', true, synthCtx));
    mod.instruments.push(instB);

    // Kick
    const bufKick = await renderDrumToBuffer('kick', params.kick, sampleRate);
    const pitchKick = calculateXMPitchParams(bufKick.sampleRate);
    const dataKick = normalizeAndConvertTo16Bit(bufKick.getChannelData(0));
    
    const sampleKick = createSample({
        name: 'Kick',
        data: dataKick,
        volume: 64,
        relativeNoteNumber: pitchKick.relativeNote,
        fineTune: pitchKick.fineTune
    });
    const instKick = createInstrument('Kick');
    addSampleToInstrument(instKick, sampleKick);
    mod.instruments.push(instKick);

    // Snare
    const bufSnare = await renderDrumToBuffer('snare', params.snare, sampleRate);
    const pitchSnare = calculateXMPitchParams(bufSnare.sampleRate);
    const dataSnare = normalizeAndConvertTo16Bit(bufSnare.getChannelData(0));

    const sampleSnare = createSample({
        name: 'Snare',
        data: dataSnare,
        volume: 64,
        relativeNoteNumber: pitchSnare.relativeNote,
        fineTune: pitchSnare.fineTune
    });
    const instSnare = createInstrument('Snare');
    addSampleToInstrument(instSnare, sampleSnare);
    mod.instruments.push(instSnare);

    // CH
    const bufCH = await renderDrumToBuffer('closedHat', params.closedHat, sampleRate);
    const pitchCH = calculateXMPitchParams(bufCH.sampleRate);
    const dataCH = normalizeAndConvertTo16Bit(bufCH.getChannelData(0));

    const sampleCH = createSample({
        name: 'Closed Hat',
        data: dataCH,
        volume: 64,
        relativeNoteNumber: pitchCH.relativeNote,
        fineTune: pitchCH.fineTune
    });
    const instCH = createInstrument('Closed Hat');
    addSampleToInstrument(instCH, sampleCH);
    mod.instruments.push(instCH);

    // OH
    const bufOH = await renderDrumToBuffer('openHat', params.openHat, sampleRate);
    const pitchOH = calculateXMPitchParams(bufOH.sampleRate);
    const dataOH = normalizeAndConvertTo16Bit(bufOH.getChannelData(0));

    const sampleOH = createSample({
        name: 'Open Hat',
        data: dataOH,
        volume: 64,
        relativeNoteNumber: pitchOH.relativeNote,
        fineTune: pitchOH.fineTune
    });
    const instOH = createInstrument('Open Hat');
    addSampleToInstrument(instOH, sampleOH);
    mod.instruments.push(instOH);

    // --- SAMPLER BANKS (instruments 7-14, channels 6-13) ---
    for (let i = 0; i < XM_SAMPLER_BANK_COUNT; i++) {
        const instName = `Sampler Bank ${i+1}`;
        const inst = createInstrument(instName);

        if (sampleBuffers && sampleBuffers[i]) {
             const buffer = sampleBuffers[i]!;
             const pitchShift = Math.round(Math.log2(params.sampler[i].playbackSpeed) * 12);
             const rawData = buffer.getChannelData(0);

             const enableLoop = buffer.duration > SAMPLER_LOOP_DURATION_THRESHOLD;
             const loopPoints = findSamplerLoopPoints(rawData, enableLoop, buffer.sampleRate);

             const data16 = normalizeAndConvertTo16Bit(rawData, -1);

             const { relativeNote, fineTune } = calculateXMPitchParams(buffer.sampleRate);

             const sample = createSample({
                name: params.sampler[i].sampleName || `Sample ${i}`,
                data: data16,
                volume: Math.min(64, Math.floor(params.sampler[i].volume * 64)),
                relativeNoteNumber: relativeNote + pitchShift,
                fineTune: fineTune,
                loopType: loopPoints.loopType,
                loopStart: loopPoints.loopStart,
                loopLength: loopPoints.loopEnd > loopPoints.loopStart ? loopPoints.loopEnd - loopPoints.loopStart : 0,
             });
             addSampleToInstrument(inst, sample);
        }
        mod.instruments.push(inst);
    }

    // --- BASS 2 (instrument 15, channel 14) ---
    // Appended after the sampler banks so the existing instrument numbering is
    // unchanged. A one-shot: the 303 VCA decays to silence, so no loop.
    const instBass2 = createInstrument('Bass 2 (303)');
    addSampleToInstrument(instBass2, await renderSynthSample('bass2', params.bass2, bass2ToSynthParams(params.bass2), 'Bass 2', false, synthCtx));
    mod.instruments.push(instBass2);

    mod.header.numberOfInstruments = mod.instruments.length;

    const { patterns, patternOrderTable, truncation } = buildXmSongPatterns({
        songStructure,
        trackStorage,
        currentPattern,
        stepCount: options.stepCount,
        trackLengths: options.trackLengths,
        arrangement: options.arrangement,
    });
    mod.patterns.push(...patterns);

    mod.header.numberOfPatterns = mod.patterns.length;
    mod.header.songLength = patternOrderTable.length;
    for (let i = 0; i < patternOrderTable.length; i++) {
        mod.header.patternOrderTable[i] = patternOrderTable[i];
    }

    const writer = new XMWriter();
    const buffer = writer.write(mod);

    // The file is written either way -- XM's row and channel limits are hard, and
    // a truncated module is still worth having. Say what was lost.
    const truncationMessage = formatTruncationMessage(truncation);
    if (truncationMessage) {
        console.warn('[xmExport]', truncationMessage, truncation);
    }

    return { bytes: new Uint8Array(buffer), truncation, truncationMessage, voices303: synthCtx.voices303 };
};
