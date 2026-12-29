/**
 * One transport step, as every stage of `useStepHandler` sees it: when it
 * sounds, the pattern it plays, the step each track reads, and the instruments.
 * The hook works out what plays; the stages next to this file sound it.
 */

import type {
    AudioEngine, AutomationTarget, Bass2Params, HatParams, KickParams, PartSequence, Pattern,
    SamplerParams, SnareParams, SynthParams, UnifiedAutomationLane,
} from '../../types';
import type { TrackKey } from '../../constants/appDefaults';
import type { StepTiming } from '../../arrangement/stepTiming';
import type { ScaleDefinition } from '../../utils/musicTheory';
import type { SongMeter } from '../../utils/songMeter';
import type { FxNoteEvent, NoteFxTrack } from '../../sequencer/noteFx/types';
import { noteFxEventsForStep } from '../../sequencer/noteFx/runtime';
import { automationStore } from '../../stores/automationStore';
import { isLaneActive, laneReadStep, resolveLaneValue, resolveParamAtStep } from '../../audio/automation/laneResolver';
import { INSTRUMENT_TRACK, lockParam } from '../../sequencer/paramLocks/knobScale';
import type { UseStepHandlerOptions } from './options';
import { NO_STEP_LOCKS, type LockEdges, type StepLocks } from './stepLocks';
import { modulatedValue, type StepModulation } from './stepModulation';
import type { InstrumentKey } from '../../stores/instrumentStore';

export interface StepContext {
    audioEngine: AudioEngine;
    /** Grid step the transport is on. */
    step: number;
    /** Steps since PLAY (never wraps). */
    absStep: number;
    /** Audio time the step sounds at. */
    time: number;
    /** Seconds per step. */
    stepTime: number;
    /** Time from this step on, in a song whose tempo changes (#1828). */
    songTiming?: StepTiming;
    meter: SongMeter;
    pattern: Pattern;
    /** Step `key` reads in its own loop or clip; -1 is a rest. */
    trackStep: (key: TrackKey) => number;
    currentScale: ScaleDefinition | null;
    /** Pattern index lanes are scoped to. */
    lanePatternIndex: number;
    /** Song step song-timeline lanes are read at (linear player only). */
    laneSongStep: number | undefined;
    /** This step's clip lanes ahead of the song lanes (#1494), or null when no sounding clip has lanes. */
    clipLayer: readonly UnifiedAutomationLane[] | null;
    /** The parameter locks on this step. The patches below already carry them. */
    locks: StepLocks;
    lockEdges: LockEdges;
    /** The song's modulators on this step, null when none moves anything. */
    modulation: StepModulation | null;
    e2e: boolean;
    synthA: SynthParams;
    synthB: SynthParams;
    bass2: Bass2Params;
    kick: KickParams;
    snare: SnareParams;
    closedHat: HatParams;
    openHat: HatParams;
    sampler: SamplerParams;
    samplerVoiceParams: UseStepHandlerOptions['samplerVoiceParamsRef']['current'];
    /** Last frequency per track: the slide source (0 = none). */
    lastFreq: Record<string, number>;
    /** Last pitch / formant per sampler bank: its slide source. */
    lastSamplerMidi: Record<number, number>;
    lastSamplerFormant: Record<number, number>;
}

/**
 * When a track's knobs reach its voice: on the step's frame where a lock starts
 * or ends and while a modulator moves one, else ahead of it.
 */
export function knobsAt(ctx: StepContext, track: TrackKey): number | undefined {
    return ctx.lockEdges[track] || ctx.modulation?.layer.movesTarget(LANE_TARGETS[track] ?? 'master') ? ctx.time : undefined;
}

const LANE_TARGETS: Partial<Record<TrackKey, AutomationTarget>> = { partA: 'synthA', partB: 'synthB', bass2: 'bass2' };

/** The lock on `param` this step, as a knob position. Sampler locks belong to a bank and are not looked up here. */
export function lockedValue(ctx: StepContext, target: AutomationTarget, param: string): number | undefined {
    if (ctx.locks === NO_STEP_LOCKS || target === 'sampler' || !(target in INSTRUMENT_TRACK)) return undefined;
    const instrument = target as Exclude<InstrumentKey, 'sampler'>;
    const track = INSTRUMENT_TRACK[instrument] as Exclude<TrackKey, 'sampler'>;
    return ctx.locks[track]?.[lockParam(instrument, param)];
}

/**
 * The automation value a note on this step plays with: its lock, else the
 * lanes, and the modulators over them (then the knob's value counts, too).
 * Resolved like the scheduler and the offline renders (laneResolver, #1384):
 * enabled, in scope for the playing pattern, first lane with a value wins.
 * Without clip lanes the store's O(1) per-param cache is read.
 */
export function automationValue(ctx: StepContext, target: AutomationTarget, param: string): number | undefined {
    const locked = lockedValue(ctx, target, param);
    const modulated = modulatedValue(ctx, target, param, locked);
    if (modulated !== undefined) return modulated;
    if (locked !== undefined) return locked;
    const { step, lanePatternIndex, laneSongStep, clipLayer } = ctx;
    if (!clipLayer) return resolveParamAtStep(automationStore.getLanesForParam(target, param), step, lanePatternIndex, laneSongStep) ?? undefined;
    for (let i = 0; i < clipLayer.length; i++) {
        const lane = clipLayer[i];
        if (lane.target !== target || lane.parameter !== param || !isLaneActive(lane, lanePatternIndex)) continue;
        const value = resolveLaneValue(lane, laneReadStep(lane, step, laneSongStep));
        if (value !== null) return value;
    }
    return undefined;
}

/**
 * Note FX (#1345): a track with an active chain plays the chain's events for
 * this step instead of the step's own note, each at its sub-step offset
 * ({@link fxTime}). Null when the track has no active chain.
 */
export function fxBucket(ctx: StepContext, track: NoteFxTrack, cacheKey: string, seq: PartSequence, tStep: number, salt: number) {
    return noteFxEventsForStep({ track, cacheKey, steps: seq.steps, tStep, absStep: ctx.absStep, meter: ctx.meter, salt });
}

export function fxTime(ctx: StepContext, e: FxNoteEvent, tStep: number): number {
    return ctx.time + (ctx.songTiming ? ctx.songTiming.at(e.start - tStep) : (e.start - tStep) * ctx.stepTime);
}

/** The step length a note of `lengthSteps` is played with: its own average when the tempo moves under it. */
export function noteStepTime(ctx: StepContext, lengthSteps = 1): number {
    return ctx.songTiming && lengthSteps > 0 ? ctx.songTiming.span(0, lengthSteps) / lengthSteps : ctx.stepTime;
}

const _chordScratch: string[] = [];

/** `root`, or root + chord in a shared scratch array (hot path): read it before the next call. */
export function stepNotes(step: { note: string; chord?: string[] }): string | string[] {
    if (!step.chord) return step.note;
    _chordScratch.length = 0;
    _chordScratch.push(step.note);
    for (let i = 0; i < step.chord.length; i++) _chordScratch.push(step.chord[i]);
    return _chordScratch;
}
