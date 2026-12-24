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
import type { ScaleDefinition } from '../../utils/musicTheory';
import type { SongMeter } from '../../utils/songMeter';
import type { FxNoteEvent, NoteFxTrack } from '../../sequencer/noteFx/types';
import { noteFxEventsForStep } from '../../sequencer/noteFx/runtime';
import { automationStore } from '../../stores/automationStore';
import { isLaneActive, laneReadStep, resolveLaneValue, resolveParamAtStep } from '../../audio/automation/laneResolver';
import type { UseStepHandlerOptions } from './options';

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
 * The automation value a note on this step plays with.
 * Resolved like the scheduler and the offline renders (laneResolver, #1384):
 * enabled, in scope for the playing pattern, first lane with a value wins.
 * Without clip lanes the store's O(1) per-param cache is read.
 */
export function automationValue(ctx: StepContext, target: AutomationTarget, param: string): number | undefined {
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
    return ctx.time + (e.start - tStep) * ctx.stepTime;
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
