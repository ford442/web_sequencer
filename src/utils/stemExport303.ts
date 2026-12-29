/**
 * The 303 parts of a stem export render through the voice they selected.
 *
 * A part is a 303 when the live path routes it to the 303 worklet: SYNTH A /
 * SYNTH B on a `303-saw` / `303-sqr` waveform, and BASS 2 always. Its stem is
 * `render303FreezeOffline` of the part's `model303` (the freeze resolver:
 * `normalizeTB303Model` plus the high-fid freeze rule) at the export's rate,
 * instead of the generic per-hit synth, which never read the voice.
 *
 * The 303 offline engines are not a drop-in for the generic path, so each part
 * is checked first: if the engine that would sound cannot play something the
 * part uses — a note FX chain, microtiming, ratchets, a filter / distortion
 * source the 303 has no stage for — the part keeps today's path and says why
 * (`Stem303PartReport`). A render that fails does the same. Nothing is dropped
 * quietly, and nothing here can end the export.
 *
 * Notes and knobs follow what `playSynth` + `Open303Manager` hand the live
 * voice: TUNE transposes, the cutoff / resonance knobs are `Hz / 8000` and
 * `Q / 20`, velocity is `round(v × 127)` with an accent above 100, a slid-into
 * note has no gate of its own. Rests and note lengths render on every engine
 * (#1773): the grid engines play them as their live voices do (a rest sends
 * nothing, every note retriggers; `playGridPattern`), openrb-338 with its own
 * gate. Every note step re-applies the part's knobs where no lane sets them,
 * as `apply*Params` does live, and the strip's drive send runs after the
 * engine (`open303StripDrive.ts`). What still differs from live is listed in
 * docs/audio-engine/303-render-vs-live.md.
 */
import { stepTimeTable, type StepTiming } from '@/arrangement/stepTiming';
import type { Bass2Params, PartSequence, SynthParams } from '@/types';
import {
    render303FreezeOffline,
    type Offline303PatternData,
    type Offline303Step,
} from '@/audio/OfflineRenderer';
import { bufferHasNonFinite, patternStepFrames, type Offline303Params } from '@/audio/offline/OfflineOpen303Engine';
import { applyOpen303StripDrive } from '@/audio/offline/open303StripDrive';
import { loadOfflineOpenrb338 } from '@/audio/offline/OfflineOpenrb338Engine';
import {
    resolveOffline303Automation,
    type OfflineAutomationReport,
} from '@/audio/offline/offlineLaneAutomation';
import { createOfflineBuffer } from '@/audio/offline/createOfflineContext';
import type { LaneTimeline, Open303LaneTarget } from '@/audio/automation/laneResolver';
import { isOpenrb338Model } from '@/audio-worklets/openrb338';
import { DEFAULT_303_PARAMS } from '@/engines/Open303Params';
import { resolveTB303FreezeJob } from '@/engines/tb303VoiceExtra';
import { normalizeTB303Model } from '@/engines/TB303Models';
import {
    DEFAULT_FILTER_SOURCE,
    DEFAULT_FILTER_TYPE,
    resolveFilterSource,
    resolveFilterType,
} from '@/engines/backends/filterSource';
import { DEFAULT_DISTORTION_SOURCE, resolveDistortionSource } from '@/engines/backends/distortionSource';
import type { UnifiedAutomationLane } from '@/types';
import { engineTelemetry } from './engineTelemetry';
import { clamp } from './math';
import { noteToMidi } from './musicTheory';
import { getPitchOffsetSemitones, transposeMidi } from './pitchOffset';
import { restStepAt } from './restSteps';
import { lockedPatch } from '../sequencer/paramLocks/knobScale';
import { locksAt } from '../sequencer/paramLocks/locks';
import { stepDurationSeconds } from './songTimeline';
import { throwIfAborted } from './stemExportBuffers';
import type { Stem303PartReport } from './stemExportTypes';

export type Stem303Track = Stem303PartReport['track'];

const LANE_TARGET: Record<Stem303Track, Open303LaneTarget> = {
    partA: 'synthA',
    partB: 'synthB',
    bass2: 'bass2',
};

/** What `Open303Manager.apply*Params` divides the part's Hz / Q by to get the knob. */
const CUTOFF_KNOB_HZ = 8000;
const RESONANCE_KNOB_Q = 20;
/** `playSynth`'s velocity when the caller sent none: 0.8 → 102, which is an accent. */
export const PLAYSYNTH_DEFAULT_VELOCITY = 0.8;
export const MIDI_VELOCITY_SCALE = 127;
/** The rate openrb-338 runs its core at; only here is it bit-exact. */
const OPENRB_BIT_EXACT_RATE = 44100;

export type Part303Params = SynthParams | Bass2Params;

export interface Stem303Options {
    tempo: number;
    /** Where each step falls, when the song's tempo changes (#1828). */
    timing?: StepTiming;
    sampleRate: number;
    signal?: AbortSignal;
    /** The song's lanes and their timeline — the ones the stem renderer resolves. */
    lanes: readonly UnifiedAutomationLane[];
    laneTimeline: LaneTimeline;
}

export interface Stem303Request {
    track: Stem303Track;
    params: Part303Params;
    /** The part's steps across the whole timeline. */
    sequence: PartSequence;
    /** The track's note FX chain is active: the events are the chain's, not the steps. */
    noteFxActive: boolean;
    /** Today's renderer for this part: the fallback, and the whole path for a part that is not a 303. */
    generic: () => Promise<AudioBuffer>;
}

export interface Stem303Renderer {
    render(request: Stem303Request): Promise<AudioBuffer>;
    /** One row per 303 part that had notes, in render order. */
    readonly reports: Stem303PartReport[];
    /** The lanes each routed part played through the 303 engine, by lane target. */
    readonly automation: Map<Open303LaneTarget, OfflineAutomationReport>;
}

/** The live path's 303 routing: a `303-*` waveform on SYNTH A / B, always on BASS 2. */
export function is303Part(track: Stem303Track, params: Part303Params): boolean {
    return track === 'bass2' || params.waveform === '303-saw' || params.waveform === '303-sqr';
}

/** The knobs the live voice has when this part plays, as `Offline303Params`. */
export function part303OfflineParams(track: Stem303Track, params: Part303Params): Partial<Offline303Params> {
    const square = params.waveform === '303-sqr';
    if (track === 'bass2') {
        const b = params as Bass2Params;
        return {
            waveform: square ? 1 : 0,
            cutoff: clamp(b.cutoff / CUTOFF_KNOB_HZ, 0, 1),
            resonance: clamp(b.resonance / RESONANCE_KNOB_Q, 0, 1),
            decay: clamp(b.decay, 0, 1),
            accent: b.accent,
            envMod: b.envMod,
            volume: b.volume,
        };
    }
    const s = params as SynthParams;
    return {
        waveform: square ? 1 : 0,
        cutoff: clamp(s.filterCutoff / CUTOFF_KNOB_HZ, 0, 1),
        resonance: clamp(s.filterResonance / RESONANCE_KNOB_Q, 0, 1),
        decay: clamp(s.decay, 0, 1),
        // SYNTH A / B never set these (`applyBass1Params` / `applyLead303Params`), so the voice keeps its defaults.
        accent: DEFAULT_303_PARAMS.accent,
        envMod: DEFAULT_303_PARAMS.envMod,
        volume: s.volume,
    };
}

/** Set on a synth part that asks for a filter or distortion stage the 303 voice has none of. */
export function foreignStageReason(track: Stem303Track, params: Part303Params): string | null {
    if (track === 'bass2') return null; // Bass2Params carries none of them
    const s = params as SynthParams;
    const stages: string[] = [];
    const filterType = resolveFilterType(s.filterType);
    const filterSource = resolveFilterSource(s.filterSource);
    const distortion = resolveDistortionSource(s.distortionSource);
    if (filterType !== DEFAULT_FILTER_TYPE) stages.push(`filter type ${filterType}`);
    if (filterSource !== DEFAULT_FILTER_SOURCE) stages.push(`filter source ${filterSource}`);
    if (distortion !== DEFAULT_DISTORTION_SOURCE) stages.push(`distortion ${distortion}`);
    return stages.length === 0
        ? null
        : `the part sets ${stages.join(', ')}; the 303 engines have their own filter and no such stage `
            + '(live 303 playback ignores them too), so this part keeps the generic synth that applies them';
}

/** The voice fields a 303 part's offline render reads. */
export type Voice303Fields = Pick<Part303Params, 'model303' | 'engine303' | 'model303Extra'>;

/** The offline engine that sounds for a 303 voice, and what that costs against live. */
export interface Resolved303Engine {
    /** The voice the part selected (`normalizeTB303Model`). */
    voice: string;
    /** The offline engine id that will render. */
    engine: string;
    /** The render is not what the part plays live. */
    degraded: boolean;
    notes: string[];
}

/**
 * The engine a freeze of this voice renders offline at `sampleRate`, with
 * Stock Open303 when the openrb-338 module is not here (as live plays).
 */
export async function resolve303OfflineEngine(voiceFields: Voice303Fields, sampleRate: number): Promise<Resolved303Engine> {
    const voice = normalizeTB303Model(voiceFields.model303, voiceFields.engine303);
    const job = resolveTB303FreezeJob(voiceFields);
    let engine: string = job.modelId;
    const notes: string[] = [];
    let degraded = false;
    if (job.modelId !== voice) notes.push(`${voice} freezes through ${job.modelId}`);
    if (isOpenrb338Model(engine)) {
        const loaded = await loadOfflineOpenrb338();
        if ('reason' in loaded) {
            engine = 'stock-open303';
            degraded = true;
            notes.push(`the openrb-338 module is unavailable (${loaded.reason}): rendered with Stock Open303, which is what the live part plays then too`);
        } else if (sampleRate !== OPENRB_BIT_EXACT_RATE) {
            notes.push(`openrb-338 is bit-exact at 44.1 kHz only; at ${sampleRate} Hz it is resampled`);
        }
    } else if (engine === 'jc303') {
        engine = 'stock-open303';
        degraded = true;
        notes.push('the offline render has no authentic jc303 (rosic) engine: it runs the Open303-family engine at Stock coefficients');
    } else if (engine === 'gpu-highfid') {
        engine = 'highfid-cpu';
        notes.push('sample-exact step timing renders gpu-highfid through highfid-cpu');
    }
    return { voice, engine, degraded, notes };
}

/** The engine has its own amplitude gate (rests, note lengths): openrb-338 only. */
export function engineHasGate(engine: string): boolean {
    return isOpenrb338Model(engine);
}

interface Capabilities {
    /**
     * The engine has its own amplitude gate (openrb-338): it plays ReBirth
     * rest steps, and a note still held when the next plain note starts is
     * not a grid for it. The grid engines play rests and note lengths as
     * their live voices do instead (`playGridPattern`).
     */
    gate: boolean;
}

function capabilitiesOf(engine: string): Capabilities {
    return { gate: engineHasGate(engine) };
}

type PatternPlan =
    | { ok: true; steps: Offline303Step[] }
    | { ok: false; reason: string };

/**
 * The part's steps as an `Offline303Step` grid, or why the engine cannot play
 * them. `engine` decides whether rests and lengths are expressible at all.
 */
function planSteps(track: Stem303Track, params: Part303Params, sequence: PartSequence, caps: Capabilities): PatternPlan {
    const steps: Offline303Step[] = [];
    // `Note.length` and the step each note sits at, for the overlap check below.
    const played: Array<{ index: number; length: number; slide: boolean }> = [];
    let playedAny = false;
    for (let i = 0; i < sequence.steps.length; i++) {
        const source = sequence.steps[i];
        // TUNE, or the step's lock on it.
        const pitchOffset = getPitchOffsetSemitones(lockedPatch(LANE_TARGET[track], params, locksAt(sequence, i)));
        const midi = source ? noteToMidi(source.note) : null;
        if (!source || midi === null) {
            // No note, or a name that does not parse: nothing reaches the voice
            // live, so a rest. A ReBirth rest step reaches the openrb voice only.
            steps.push((caps.gate ? rebirthRestStep(track, sequence, i, pitchOffset) : null) ?? { note: 0, rest: true });
            continue;
        }
        if (source.microtiming !== undefined && source.microtiming !== 0) {
            return { ok: false, reason: `step ${i + 1} has microtiming, which the step grid cannot place` };
        }
        if (source.retrigger !== undefined && source.retrigger > 1) {
            return { ok: false, reason: `step ${i + 1} retriggers, which the step grid cannot play` };
        }
        const length = source.length ?? 1;
        if (!(length > 0) || !Number.isFinite(length)) {
            return { ok: false, reason: `step ${i + 1} has a note length of ${String(length)}` };
        }
        const slide = source.slide === true && playedAny;
        // BASS 2 never sends a step velocity to the voice (`bass2NoteParamsFor`), so it plays every note at playSynth's default.
        const velocity = Math.round((track === 'bass2' ? PLAYSYNTH_DEFAULT_VELOCITY : source.velocity ?? PLAYSYNTH_DEFAULT_VELOCITY) * MIDI_VELOCITY_SCALE);
        const step: Offline303Step = { note: transposeMidi(midi, pitchOffset), velocity };
        if (source.slide === true) step.slide = true;
        if (length !== 1) step.gate = length;
        steps.push(step);
        played.push({ index: i, length, slide });
        playedAny = true;
    }
    // openrb-338: a note that is still sounding when the next plain note starts
    // would be closed by it live, and its own gate close would arrive later:
    // not a grid. The grid engines' live voices release it at that note-on and
    // drop the stale note-off (MonoNoteEngine), which is what they render.
    for (let n = 0; caps.gate && n + 1 < played.length; n++) {
        const a = played[n];
        const b = played[n + 1];
        if (!a.slide && !b.slide && a.index + a.length > b.index) {
            return { ok: false, reason: `the note at step ${a.index + 1} is still held when the note at step ${b.index + 1} starts` };
        }
    }
    return { ok: true, steps };
}

/**
 * An RBS-imported rest on empty step `index` (`PartSequence.rests`) as the
 * ReBirth rest the live voice plays there (`playRest303`): the rest's pitch
 * with TUNE, its velocity mapped as a note's (BASS 2: `playSynth`'s default,
 * as for its notes), its note-off `length` steps later. Only reached for an
 * engine with a gate (openrb-338), the only voice that plays rests live.
 */
function rebirthRestStep(track: Stem303Track, sequence: PartSequence, index: number, pitchOffset: number): Offline303Step | null {
    if (sequence.steps[index]) return null;
    const rest = restStepAt(sequence, index);
    const midi = rest ? noteToMidi(rest.note) : null;
    if (!rest || midi === null || !(rest.length > 0) || !Number.isFinite(rest.length)) return null;
    const velocity = Math.round((track === 'bass2' ? PLAYSYNTH_DEFAULT_VELOCITY : rest.velocity) * MIDI_VELOCITY_SCALE);
    const step: Offline303Step = { note: transposeMidi(midi, pitchOffset), velocity, rest: true, rebirthRest: true, gate: rest.length };
    if (rest.slide === true) step.slide = true;
    return step;
}

/**
 * The knobs `Open303Manager.apply*Params` re-sends with every note:
 * `applyLead303Params` / `applyBass1Params` for SYNTH A / B (`playSynth`), the
 * step handler's `applyBass2Params` for BASS 2, which also sends accent and
 * env mod. Waveform is fixed per part here, so it is left out.
 */
export function knobFieldsFor(track: Stem303Track): ReadonlyArray<keyof Offline303Params> {
    return track === 'bass2'
        ? ['cutoff', 'resonance', 'decay', 'accent', 'envMod', 'volume']
        : ['cutoff', 'resonance', 'decay', 'volume'];
}

/**
 * Lane values per step, plus the knob value on every note step whose lanes
 * leave a re-sent knob unset — what the live voice gets: the scheduler sends a
 * lane's value on each step it covers, and each note re-applies the part's
 * knobs (a lane value on that step lands on the step's frame, after them).
 * Without this, a lane that stops (a pattern-scoped lane in song mode, a clip
 * that ends) would hold its last value offline where live returns to the knob.
 * Undefined when no lane plays.
 */
export function knobsOnNoteSteps(
    steps: readonly Offline303Step[],
    laneSteps: ReadonlyArray<Partial<Offline303Params> | undefined> | undefined,
    knobs: Partial<Offline303Params>,
    fields: ReadonlyArray<keyof Offline303Params>,
): Array<Partial<Offline303Params> | undefined> | undefined {
    if (!laneSteps) return undefined;
    const current: Partial<Offline303Params> = { ...knobs };
    return steps.map((step, i) => {
        const lane = laneSteps[i];
        let out: Partial<Offline303Params> | undefined;
        if (!step.rest) {
            for (const field of fields) {
                if (lane?.[field] !== undefined || knobs[field] === undefined) continue;
                if (current[field] !== knobs[field]) (out ??= {})[field] = knobs[field];
            }
        }
        if (lane) out = { ...out, ...lane };
        if (out) Object.assign(current, out);
        return out;
    });
}

/**
 * The strip's drive send per step, as changes: on a step a drive lane covers,
 * the lane (the scheduler sends it on every step); on any other note step,
 * the step's own drive, else the part's DRIVE knob (`playSynth`:
 * `noteParams.drive ?? params.drive || 0`, sent with every note); a rest step
 * keeps what was set. `points` are a modulator's values inside the steps.
 */
export function stripDriveChanges(
    steps: readonly Offline303Step[],
    sequence: PartSequence,
    params: Part303Params,
    laneDrive: ReadonlyArray<number | undefined> | undefined,
    points: ReadonlyArray<{ step: number; amount: number }> = [],
): Array<{ step: number; amount: number }> {
    const knob = clamp(params.drive || 0, 0, 1);
    const changes: Array<{ step: number; amount: number }> = [];
    let current = 0; // the patch's wet gain until the first note sets it
    let nextPoint = 0;
    for (let i = 0; i < steps.length; i++) {
        for (; nextPoint < points.length && points[nextPoint].step < i; nextPoint++) {
            changes.push(points[nextPoint]);
            current = points[nextPoint].amount;
        }
        const lane = laneDrive?.[i];
        let next: number | undefined;
        if (lane !== undefined) next = lane;
        else if (!steps[i].rest) next = clamp(sequence.steps[i]?.drive ?? knob, 0, 1);
        if (next === undefined || next === current) continue;
        changes.push({ step: i, amount: next });
        current = next;
    }
    changes.push(...points.slice(nextPoint));
    return changes;
}

/** Mono samples as the stereo buffer every stem is. */
function monoToStereoBuffer(mono: Float32Array, sampleRate: number): AudioBuffer {
    const out = createOfflineBuffer({ channels: 2, length: Math.max(1, mono.length), sampleRate });
    out.getChannelData(0).set(mono);
    out.getChannelData(1).set(mono);
    return out;
}

function reportFallback(track: Stem303Track, voice: string, reason: string): void {
    const message = `[stem export] ${track}: 303 voice "${voice}" not rendered offline — generic synth used: ${reason}`;
    console.warn(message);
    try {
        engineTelemetry.registerResolution(`stem-export-${track}-303`, 'generic-synth', `${voice}: ${reason}`);
    } catch {
        /* telemetry optional */
    }
}

export function createStem303Renderer(options: Stem303Options): Stem303Renderer {
    const reports: Stem303PartReport[] = [];
    const automation = new Map<Open303LaneTarget, OfflineAutomationReport>();

    const genericRow = (track: Stem303Track, voice: string, reason: string): Stem303PartReport => ({
        track,
        voice,
        route: 'generic-synth',
        renderedBy: 'generic-synth',
        degraded: true,
        notes: [reason],
    });

    async function render(request: Stem303Request): Promise<AudioBuffer> {
        const { track, params, sequence } = request;
        const { tempo, sampleRate, signal } = options;
        // Not a 303, or nothing to voice: the generic call, untouched.
        if (!is303Part(track, params) || !sequence.steps.some(Boolean)) return request.generic();
        throwIfAborted(signal);

        const voiceFields = { model303: params.model303, engine303: params.engine303, model303Extra: params.model303Extra };
        const voice = normalizeTB303Model(params.model303, params.engine303);
        const fallBack = (reason: string): Promise<AudioBuffer> => {
            reportFallback(track, voice, reason);
            reports.push(genericRow(track, voice, reason));
            return request.generic();
        };

        if (request.noteFxActive) {
            return fallBack('a note FX chain is active: its events (arp, ratchet, chord, humanize) are not a one-note-per-step grid');
        }
        const foreign = foreignStageReason(track, params);
        if (foreign) return fallBack(foreign);

        const { engine, notes, degraded } = await resolve303OfflineEngine(voiceFields, sampleRate);

        const plan = planSteps(track, params, sequence, capabilitiesOf(engine));
        if (!plan.ok) return fallBack(plan.reason);

        const target = LANE_TARGET[track];
        const lanes303 = resolveOffline303Automation(
            options.lanes,
            options.laneTimeline,
            target,
            { stripDrive: true, part: { patch: params, sequence } },
        );
        const knobs = part303OfflineParams(track, params);
        const paramSteps = knobsOnNoteSteps(plan.steps, lanes303.paramSteps, knobs, knobFieldsFor(track));
        const pattern: Offline303PatternData = {
            steps: plan.steps,
            tempo,
            stepDurationSec: stepDurationSeconds(tempo),
            exactStepTiming: true,
            ...(options.timing ? { stepTimes: stepTimeTable(options.timing, plan.steps.length) } : {}),
            params: knobs,
            ...(paramSteps ? { paramSteps } : {}),
            ...(lanes303.paramPoints ? { paramPoints: lanes303.paramPoints } : {}),
        };

        try {
            const rendered = await render303FreezeOffline(voiceFields, pattern, { sampleRate });
            throwIfAborted(signal);
            const frameOf = patternStepFrames(pattern, sampleRate);
            const drive = stripDriveChanges(plan.steps, sequence, params, lanes303.driveSteps, lanes303.drivePoints)
                .map(({ step, amount }) => ({ frame: frameOf(step), amount }));
            applyOpen303StripDrive(rendered.buffer, drive);
            if (bufferHasNonFinite(rendered.buffer)) throw new Error('non-finite samples in the render');
            automation.set(target, lanes303.report);
            reports.push({ track, voice, route: '303-offline', renderedBy: engine, degraded, notes });
            return monoToStereoBuffer(rendered.buffer, sampleRate);
        } catch (error) {
            if (signal?.aborted) throw error;
            return fallBack(`the 303 render failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    return { render, reports, automation };
}

/**
 * The generic stem renderer reports every lane as if it played them; a part
 * that went through the 303 engine played its own set. Swap those rows.
 */
export function mergeRoutedAutomation(
    report: OfflineAutomationReport,
    routed: ReadonlyMap<Open303LaneTarget, OfflineAutomationReport>,
): OfflineAutomationReport {
    if (routed.size === 0) return report;
    const owned = (lane: string) => [...routed.keys()].some((target) => lane.startsWith(`${target}.`));
    const rows = [...routed.values()];
    return {
        applied: [...report.applied.filter((lane) => !owned(lane)), ...rows.flatMap((r) => r.applied)].sort(),
        notRendered: [...report.notRendered.filter((skip) => !owned(skip.lane)), ...rows.flatMap((r) => r.notRendered)]
            .sort((a, b) => a.lane.localeCompare(b.lane)),
    };
}
