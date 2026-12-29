import type {
    PartSequence,
    SynthParams,
    KickParams,
    SnareParams,
    HatParams,
    SamplerBankParams,
    Bass2Params,
} from '../types';
import { freezeSynthTrack } from './trackFreezer';
import { renderSynthToBuffer, renderDrumToBuffer, type RenderSynthEngines, type SynthFilterCurve } from './renderAudio';
import type { PatternAutomation } from '../audio/offline/offlineLaneAutomation';
import { getTunedFrequency, midiToNote } from './musicTheory';
import { stepDurationSeconds } from './songTimeline';
import { uniformStepTiming, type StepTiming } from '../arrangement/stepTiming';
import { createOfflineBuffer, createOfflineContext } from '../audio/offline/createOfflineContext';
import { renderNoteFxTimeline } from '../sequencer/noteFx/chain';
import { chainIsActive, type NoteFxChain } from '../sequencer/noteFx/types';
import type { NoteFxParamLookup } from '../sequencer/noteFx/params';
import { macroEngineForWaveform } from '../engines/MacroParams';
import { lockedPatch } from '../sequencer/paramLocks/knobScale';
import { hasLocks, locksAt } from '../sequencer/paramLocks/locks';
import { renderMacroBuffer, type OfflineMacroNote, type OfflineMacroPatchChange } from '../audio/offline/OfflineMacroEngine';
import { noteToMidi } from './musicTheory';

export type PatternRenderEngines = RenderSynthEngines;

/**
 * A track's note FX chain for an offline render (#1345). The render plays
 * the chain's events — the same `renderNoteFx` output the live step handler
 * schedules — instead of the steps.
 */
export interface PatternNoteFx {
    chain: NoteFxChain;
    /** The track's own loop length (each pass seeds like the live clock). */
    loopLength: number;
    /** Where loop passes start when the timeline re-anchors them (Song Mode). */
    passStarts?: readonly number[];
    /** Distinguishes sampler banks that share the sampler chain. */
    salt?: number;
    lookup?: NoteFxParamLookup;
}

export interface PatternRenderOptions {
    sequence: PartSequence;
    tempo: number;
    /** The song's tempo map on this sequence (#1828). Absent: `tempo` throughout. */
    timing?: StepTiming;
    sampleRate: number;
    signal?: AbortSignal;
    engines?: PatternRenderEngines;
    noteFx?: PatternNoteFx;
    /** The track's song automation lanes on this sequence's steps (#1384). */
    automation?: PatternAutomation;
}

/** One note to bounce: start / length in steps. */
interface Hit {
    start: number;
    length: number;
    note: string;
    velocity: number;
}

function noteFxHits(sequence: PartSequence, fx: PatternNoteFx | undefined): Hit[] | null {
    if (!fx || !chainIsActive(fx.chain)) return null;
    return renderNoteFxTimeline(sequence.steps, fx.chain, {
        loopLength: fx.loopLength,
        passStarts: fx.passStarts,
        salt: fx.salt,
        lookup: fx.lookup,
    }).map((e) => ({ start: e.start, length: e.length, note: midiToNote(e.pitch), velocity: e.velocity }));
}

const timingOf = (tempo: number, timing: StepTiming | undefined): StepTiming =>
    timing ?? uniformStepTiming(stepDurationSeconds(tempo), tempo);

/** Bounce `hits` with `renderHit` per distinct (note, length), velocity as gain. */
async function renderHits(
    totalSteps: number,
    timing: StepTiming,
    sampleRate: number,
    hits: readonly Hit[],
    renderHit: (note: string, lengthSteps: number, start: number) => Promise<AudioBuffer | null>,
    signal?: AbortSignal,
    /** Extra cache key for hits whose sound depends on where they start (automation). */
    hitKey?: (hit: Hit) => string,
): Promise<AudioBuffer> {
    throwIfAborted(signal);
    const offlineCtx = createOfflineContext({ channels: 2, durationSeconds: timing.at(totalSteps), sampleRate });
    const rendered = new Map<string, AudioBuffer | null>();
    for (const hit of hits) {
        throwIfAborted(signal);
        const key = `${hit.note}:${hit.length}${hitKey ? `:${hitKey(hit)}` : ''}`;
        if (!rendered.has(key)) rendered.set(key, await renderHit(hit.note, hit.length, hit.start));
        const buffer = rendered.get(key);
        if (!buffer) continue;
        const time = timing.at(hit.start);
        const source = offlineCtx.createBufferSource();
        source.buffer = buffer;
        const gain = offlineCtx.createGain();
        gain.gain.setValueAtTime(hit.velocity, time);
        source.connect(gain);
        gain.connect(offlineCtx.destination);
        source.start(time);
    }
    throwIfAborted(signal);
    return offlineCtx.startRendering();
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw new DOMException('Export cancelled', 'AbortError');
    }
}

function mapWaveformForFreeze(waveform: string): string {
    if (waveform.includes('saw') || waveform === '303-saw') return 'saw';
    if (waveform.includes('sqr') || waveform === '303-sqr' || waveform === 'square') return 'square';
    if (waveform.includes('tri')) return 'tri';
    if (waveform.includes('sin')) return 'sin';
    return 'saw';
}

export function bass2ToSynthParams(bass2: Bass2Params): SynthParams {
    return {
        waveform: bass2.waveform === '303-saw' ? 'sawtooth' : 'square',
        pitch: bass2.pitch,
        filterCutoff: bass2.cutoff,
        filterResonance: bass2.resonance,
        filterMode: bass2.filterMode,
        drive: bass2.drive ?? 0,
        attack: 0.01,
        decay: bass2.decay,
        sustain: 0.5,
        release: 0.1,
        length: 0.25,
        volume: bass2.volume,
        delayTime: 0,
        delayFeedback: 0,
        delayMix: 0,
    };
}

function hasAutomation(automation: PatternAutomation | undefined): automation is PatternAutomation {
    const any = (values: ReadonlyArray<number | null> | undefined) => !!values?.some((v) => v !== null);
    return !!automation && (any(automation.filterCutoff) || any(automation.filterResonance) || any(automation.decay));
}

/**
 * One note's params under the track's automation (#1384): the values on the
 * note's first step replace the knob's (decay shapes the envelope, so it is
 * read there only), and on a 303 voice every later step the note holds
 * through (and every point of a modulator inside one) moves the filter again — a step with no value keeps
 * the last one, as a param the scheduler set does.
 */
function automatedHit(
    params: SynthParams,
    automation: PatternAutomation | undefined,
    start: number,
    lengthSteps: number,
    timing: StepTiming,
): { params: SynthParams; curve?: SynthFilterCurve } {
    if (!automation) return { params };
    const first = Math.floor(start);
    const at = (values: ReadonlyArray<number | null> | undefined, step: number) => values?.[step] ?? null;
    const cutoff = at(automation.filterCutoff, first);
    const resonance = at(automation.filterResonance, first);
    const decay = at(automation.decay, first);
    const hitParams = cutoff === null && resonance === null && decay === null
        ? params
        : {
            ...params,
            filterCutoff: cutoff ?? params.filterCutoff,
            filterResonance: resonance ?? params.filterResonance,
            decay: decay ?? params.decay,
        };
    if (!automation.perStep) return { params: hitParams };

    const curve: Array<{ time: number; filterCutoff?: number; filterResonance?: number }> = [];
    for (let step = first; step < start + lengthSteps; step++) {
        const points = automation.filterPoints?.[step];
        if (points) {
            for (const { at, ...filter } of points) {
                if (step + at > start && step + at < start + lengthSteps) curve.push({ time: timing.span(start, step + at - start), ...filter });
            }
            continue;
        }
        if (step === first) continue;
        const c = at(automation.filterCutoff, step);
        const r = at(automation.filterResonance, step);
        if (c === null && r === null) continue;
        curve.push({
            time: timing.span(start, step - start),
            ...(c !== null ? { filterCutoff: c } : {}),
            ...(r !== null ? { filterResonance: r } : {}),
        });
    }
    return curve.length > 0 ? { params: hitParams, curve } : { params: hitParams };
}

async function renderWithOfflineSteps(
    sequence: PartSequence,
    timing: StepTiming,
    sampleRate: number,
    renderHit: (stepIndex: number, time: number) => Promise<AudioBuffer | null>,
    signal?: AbortSignal,
): Promise<AudioBuffer> {
    throwIfAborted(signal);
    const offlineCtx = createOfflineContext({ channels: 2, durationSeconds: timing.at(sequence.steps.length), sampleRate });

    for (let step = 0; step < sequence.steps.length; step++) {
        throwIfAborted(signal);
        const note = sequence.steps[step];
        if (!note) continue;

        const time = timing.at(step);
        const hitBuffer = await renderHit(step, time);
        if (!hitBuffer) continue;

        const source = offlineCtx.createBufferSource();
        source.buffer = hitBuffer;
        const gain = offlineCtx.createGain();
        gain.gain.setValueAtTime(note.velocity ?? 1, time);
        source.connect(gain);
        gain.connect(offlineCtx.destination);
        source.start(time);
    }

    throwIfAborted(signal);
    return offlineCtx.startRendering();
}

function monoToStereo(buffer: AudioBuffer, sampleRate: number): AudioBuffer {
    if (buffer.numberOfChannels >= 2) return buffer;
    const out = createOfflineBuffer({ channels: 2, length: buffer.length, sampleRate });
    const mono = buffer.getChannelData(0);
    out.copyToChannel(mono, 0);
    out.copyToChannel(mono, 1);
    return out;
}

/**
 * The notes of a pattern for an offline macro render: every step note and its
 * chord notes (the part is polyphonic), with slide, velocity and the step's
 * timbre — or the note FX chain's events when one is active.
 */
function macroNotes(sequence: PartSequence, timing: StepTiming, fxHits: Hit[] | null): OfflineMacroNote[] {
    const notes: OfflineMacroNote[] = [];
    if (fxHits) {
        for (const hit of fxHits) {
            const midi = noteToMidi(hit.note);
            if (midi === null) continue;
            notes.push({ midi, velocity: hit.velocity, startSeconds: timing.at(hit.start), durationSeconds: timing.span(hit.start, hit.length) });
        }
        return notes;
    }
    sequence.steps.forEach((step, i) => {
        if (!step) return;
        const durationSeconds = timing.span(i, step.length ?? 1);
        const timbre = step.timbre !== undefined ? step.timbre - 0.5 : undefined;
        for (const name of [step.note, ...(step.chord ?? [])]) {
            const midi = noteToMidi(name);
            if (midi === null) continue; // not a note name: never sounds
            notes.push({ midi, velocity: step.velocity ?? 0.8, startSeconds: timing.at(i), durationSeconds, slide: !!step.slide, timbre });
        }
    });
    return notes;
}

/**
 * The part's patch along a macro render with parameter locks, as live playback
 * sends it: a note takes the locked patch whole, and on every step the macro
 * knobs go to that step's locks or back to the patch (the scheduler), while
 * VOLUME and TUNE wait for the next note. Modulated knobs move inside the steps.
 */
function macroPatches(params: SynthParams, sequence: PartSequence, timing: StepTiming, fxHits: Hit[] | null, modulated: PatternAutomation['macroPoints']): OfflineMacroPatchChange[] | undefined {
    if (!hasLocks(sequence) && !modulated) return undefined;
    const onsets = new Set(fxHits?.map((hit) => Math.floor(hit.start)));
    const out: OfflineMacroPatchChange[] = [];
    let current = params;
    sequence.steps.forEach((note, step) => {
        const locked = lockedPatch('synthA', params, locksAt(sequence, step));
        const next = (fxHits ? onsets.has(step) : note)
            ? locked
            : { ...current, macro: locked.macro };
        const same = next.volume === current.volume && next.pitch === current.pitch
            && JSON.stringify(next.macro) === JSON.stringify(current.macro);
        if (!same) out.push({ startSeconds: timing.at(step), params: next });
        current = next;
        for (const { at, macro } of modulated?.[step] ?? []) {
            current = { ...current, macro: { ...current.macro, ...macro } };
            out.push({ startSeconds: timing.at(step + at), params: current });
        }
    });
    return out;
}

export async function renderSynthPattern(
    params: SynthParams,
    options: PatternRenderOptions,
): Promise<AudioBuffer> {
    const { sequence, tempo, sampleRate, signal, engines } = options;
    throwIfAborted(signal);
    const automation = hasAutomation(options.automation) ? options.automation : undefined;
    const timing = timingOf(tempo, options.timing);
    // A step's locks are on the patch its note renders with (BASS 2 arrives as SynthParams, under the same names).
    const locked = hasLocks(sequence);
    const renderAutomatedHit = (note: string, start: number, lengthSteps: number) => {
        const patch = locked ? lockedPatch('synthA', params, locksAt(sequence, Math.floor(start))) : params;
        const hit = automatedHit(patch, automation, start, lengthSteps, timing);
        return renderSynthToBuffer(hit.params, note, timing.span(start, lengthSteps), engines, sampleRate, hit.curve);
    };

    // Note FX: the chain's events, not the steps (the Pyodide freezer only
    // reads steps, so a chain always takes the Web Audio path).
    const fxHits = noteFxHits(sequence, options.noteFx);

    // Macro models render through the same wasm the live part runs. When it
    // cannot run here the model's documented fallback waveform renders below
    // (reported once by renderMacroBuffer).
    const macroEngine = macroEngineForWaveform(params.waveform);
    if (macroEngine) {
        const rendered = await renderMacroBuffer({
            params,
            engine: macroEngine,
            notes: macroNotes(sequence, timing, fxHits),
            patches: macroPatches(params, sequence, timing, fxHits, options.automation?.macroPoints),
            durationSeconds: timing.at(sequence.steps.length),
            sampleRate,
        });
        throwIfAborted(signal);
        if (rendered) return rendered;
        params = { ...params, waveform: macroEngine.fallback };
    }
    if (fxHits) {
        return renderHits(
            sequence.steps.length,
            timing,
            sampleRate,
            fxHits,
            (note, lengthSteps, start) => renderAutomatedHit(note, start, lengthSteps),
            signal,
            automation || locked
                ? (hit) => String(hit.start)
                // Under a tempo map two equal notes can last differently.
                : options.timing && ((hit) => timing.span(hit.start, hit.length).toFixed(7)),
        );
    }

    // The Pyodide freezer takes one set of params for the whole track, so an
    // automated or locked track renders per hit below; so does one under a
    // tempo map, as it also takes one tempo.
    if (engines?.pyodide && !automation && !locked && !options.timing) {
        const freezeParams = {
            ...params,
            waveform: mapWaveformForFreeze(params.waveform),
            bpm: tempo,
        };
        const mono = await freezeSynthTrack(engines.pyodide, sequence, freezeParams as SynthParams, {
            bpm: tempo,
            sampleRate,
        });
        throwIfAborted(signal);
        return monoToStereo(mono, sampleRate);
    }

    return renderWithOfflineSteps(
        sequence,
        timing,
        sampleRate,
        async (_step, _time) => {
            const note = sequence.steps[_step];
            if (!note) return null;
            // Render the hit at the target rate: a buffer recorded at another
            // rate would be resampled on playback into the offline context.
            return renderAutomatedHit(note.note, _step, note.length ?? 1);
        },
        signal,
    );
}

export async function renderDrumPattern(
    drumType: 'kick' | 'snare' | 'closedHat' | 'openHat',
    params: KickParams | SnareParams | HatParams,
    options: PatternRenderOptions,
): Promise<AudioBuffer> {
    const { sequence, tempo, sampleRate, signal } = options;
    throwIfAborted(signal);
    const timing = timingOf(tempo, options.timing);

    // Every hit is the live kit (see renderDrumToBuffer). The Python drum
    // freezer is a different kit and is not on the default path.
    return renderWithOfflineSteps(
        sequence,
        timing,
        sampleRate,
        async (step) => {
            if (!sequence.steps[step]) return null;
            return renderDrumToBuffer(drumType, lockedPatch(drumType, params, locksAt(sequence, step)), sampleRate);
        },
        signal,
    );
}

export async function renderSamplerBankPattern(
    sequence: PartSequence,
    sampleBuffer: AudioBuffer | null,
    bankParams: SamplerBankParams,
    tempo: number,
    sampleRate: number,
    signal?: AbortSignal,
    noteFx?: PatternNoteFx,
    songTiming?: StepTiming,
): Promise<AudioBuffer> {
    throwIfAborted(signal);
    const timing = timingOf(tempo, songTiming);
    const offlineCtx = createOfflineContext({ channels: 2, durationSeconds: timing.at(sequence.steps.length), sampleRate });

    if (!sampleBuffer) {
        return offlineCtx.startRendering();
    }

    const hits: Hit[] = noteFxHits(sequence, noteFx) ?? sequence.steps.flatMap((note, step) =>
        note ? [{ start: step, length: note.length ?? 1, note: note.note, velocity: note.velocity ?? 1 }] : [],
    );
    const rootFreq = getTunedFrequency('C4', '12-TET', 'C') as number;
    for (const hit of hits) {
        throwIfAborted(signal);
        const time = timing.at(hit.start);
        const noteFreq = getTunedFrequency(hit.note, '12-TET', 'C');
        if (noteFreq === null) continue; // not a note name: never sounds
        const patch = lockedPatch('sampler', bankParams, locksAt(sequence, Math.floor(hit.start)));
        const playbackRate = (noteFreq / rootFreq) * patch.playbackSpeed;

        const source = offlineCtx.createBufferSource();
        source.buffer = sampleBuffer;
        source.playbackRate.setValueAtTime(playbackRate, time);

        const gain = offlineCtx.createGain();
        const velocity = hit.velocity * patch.volume;
        gain.gain.setValueAtTime(velocity, time);

        source.connect(gain);
        gain.connect(offlineCtx.destination);
        source.start(time, 0, timing.span(hit.start, hit.length));
    }

    throwIfAborted(signal);
    return offlineCtx.startRendering();
}
