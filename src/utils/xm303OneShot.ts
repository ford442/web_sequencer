/**
 * The 303 instruments of an XM export, rendered in the voice the part selected.
 *
 * XM is a sample tracker: each instrument is one sample, repitched per note,
 * and a row carries only a note and a volume. So a 303 part's instrument is a
 * one-shot of its selected voice (`model303`, through `render303FreezeOffline`
 * like a stem or a freeze) playing C4 with TUNE applied, at the export's rate:
 * the knobs, filter and envelope are the voice's own, where the old sample was
 * the generic oscillator + lowpass that never read the voice.
 *
 * What the format cannot hold stays out, and the report says so: per-note
 * accent, slide, note length, rests and knob automation all live in the 303's
 * own state from note to note, and an XM note just replays the one sample.
 *
 * A part that is not a 303 (SYNTH A / B off the `303-*` waveforms), a part that
 * sets a filter or distortion stage the 303 has none of, or a render that fails
 * keeps the generic one-shot, with the reason in `Stem303PartReport.notes`.
 */
import { render303FreezeOffline, type Offline303PatternData, type Offline303Step } from '../audio/OfflineRenderer';
import { bufferHasNonFinite } from '../audio/offline/OfflineOpen303Engine';
import { engineTelemetry } from './engineTelemetry';
import { getPitchOffsetSemitones, transposeMidi } from './pitchOffset';
import { stepDurationSeconds } from './songTimeline';
import {
    MIDI_VELOCITY_SCALE,
    PLAYSYNTH_DEFAULT_VELOCITY,
    engineHasGate,
    foreignStageReason,
    is303Part,
    part303OfflineParams,
    resolve303OfflineEngine,
    type Part303Params,
    type Stem303Track,
} from './stemExport303';
import type { Stem303PartReport } from './stemExportTypes';

/** The note every XM instrument sample is rendered at (the sample's C-4). */
const XM_SAMPLE_MIDI = 60;
/** A 303 one-shot is at least this long: the VCA tail outlasts the generic pluck's 1 s. */
export const XM_303_MIN_SECONDS = 2;
/** Trailing samples below this are cut from the one-shot. */
const SILENCE_FLOOR = 1e-5;
/**
 * An engine with no gate offline cannot rest after its note (and highfid-cpu,
 * with no VCA envelope, holds it for as long as the render runs), so its
 * one-shot is one song step, the note's live gate, with this fade where the
 * release would be.
 */
export const XM_303_GATELESS_FADE_SECONDS = 0.005;

/** What the format leaves out of every 303 instrument, said once per row. */
const GATELESS_NOTE =
    'this engine has no gate offline: the sample is one song step of the held note with a short fade, not its live release';

export const XM_303_FORMAT_NOTE =
    'XM plays one sample per instrument: per-note accent, slide, note length, rests and knob automation are not in the module';

export interface Xm303OneShotRequest {
    track: Stem303Track;
    params: Part303Params;
    /** Length of the one-shot before its trailing silence is cut. */
    durationSeconds: number;
    tempo: number;
    sampleRate: number;
}

export type Xm303OneShot =
    | { route: '303-offline'; samples: Float32Array; report: Stem303PartReport }
    | { route: 'generic-synth'; report: Stem303PartReport | null };

/**
 * One note of the part's selected 303 voice, as an XM instrument sample, or
 * why it keeps the generic one-shot (`report` is null for a part that is not a
 * 303 at all, which is not worth a row).
 */
export async function render303XmOneShot(request: Xm303OneShotRequest): Promise<Xm303OneShot> {
    const { track, params, tempo, sampleRate } = request;
    if (!is303Part(track, params)) return { route: 'generic-synth', report: null };
    const voiceFields = { model303: params.model303, engine303: params.engine303, model303Extra: params.model303Extra };
    const resolved = await resolve303OfflineEngine(voiceFields, sampleRate);
    const fallBack = (reason: string): Xm303OneShot => {
        reportXmFallback(track, resolved.voice, reason);
        return {
            route: 'generic-synth',
            report: { track, voice: resolved.voice, route: 'generic-synth', renderedBy: 'generic-synth', degraded: true, notes: [reason] },
        };
    };

    const foreign = foreignStageReason(track, params);
    if (foreign) return fallBack(foreign);

    const pattern: Offline303PatternData = {
        ...oneShotSteps(params, resolved.engine, request.durationSeconds, tempo),
        tempo,
        exactStepTiming: true,
        params: part303OfflineParams(track, params),
    };
    try {
        const rendered = await render303FreezeOffline(voiceFields, pattern, { sampleRate });
        if (bufferHasNonFinite(rendered.buffer)) throw new Error('non-finite samples in the render');
        const samples = engineHasGate(resolved.engine)
            ? trimTrailingSilence(rendered.buffer)
            : fadeOut(rendered.buffer, Math.round(XM_303_GATELESS_FADE_SECONDS * sampleRate));
        if (!samples.some((v) => Math.abs(v) >= SILENCE_FLOOR)) throw new Error('the render is silent');
        return {
            route: '303-offline',
            samples,
            report: {
                track,
                voice: resolved.voice,
                route: '303-offline',
                renderedBy: resolved.engine,
                degraded: resolved.degraded,
                notes: [
                    ...resolved.notes,
                    ...(engineHasGate(resolved.engine) ? [] : [GATELESS_NOTE]),
                    XM_303_FORMAT_NOTE,
                ],
            },
        };
    } catch (error) {
        return fallBack(`the 303 render failed: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/**
 * The one-shot's step grid. The note is held for one song step, as a sequencer
 * step is. A gated engine (openrb-338) then rests while the tail rings out; an
 * engine with no gate cannot rest, so its render ends with the step.
 */
function oneShotSteps(
    params: Part303Params,
    engine: string,
    durationSeconds: number,
    tempo: number,
): Pick<Offline303PatternData, 'steps' | 'stepDurationSec'> {
    const seconds = Math.max(XM_303_MIN_SECONDS, durationSeconds);
    // A step with no velocity plays at playSynth's default, which is what an XM note at full volume stands for.
    const note: Offline303Step = {
        note: transposeMidi(XM_SAMPLE_MIDI, getPitchOffsetSemitones(params)),
        velocity: Math.round(PLAYSYNTH_DEFAULT_VELOCITY * MIDI_VELOCITY_SCALE),
    };
    const step = stepDurationSeconds(tempo);
    if (!engineHasGate(engine)) return { steps: [note], stepDurationSec: step };
    const count = Math.max(2, Math.ceil(seconds / step));
    const rests: Offline303Step[] = Array.from({ length: count - 1 }, () => ({ note: 0, rest: true }));
    return { steps: [note, ...rests], stepDurationSec: step };
}

/** The samples up to the last one above the silence floor. */
export function trimTrailingSilence(samples: Float32Array): Float32Array {
    let end = samples.length;
    while (end > 0 && Math.abs(samples[end - 1]) < SILENCE_FLOOR) end--;
    return end === samples.length ? samples : samples.slice(0, end);
}

/** The samples with a linear fade to zero over the last `frames`. */
function fadeOut(samples: Float32Array, frames: number): Float32Array {
    const out = samples.slice();
    const n = Math.min(frames, out.length);
    for (let i = 0; i < n; i++) out[out.length - n + i] *= (n - 1 - i) / n;
    return out;
}

function reportXmFallback(track: Stem303Track, voice: string, reason: string): void {
    console.warn(`[xm export] ${track}: 303 voice "${voice}" not rendered offline — generic synth used: ${reason}`);
    try {
        engineTelemetry.registerResolution(`xm-export-${track}-303`, 'generic-synth', `${voice}: ${reason}`);
    } catch {
        /* telemetry optional */
    }
}
