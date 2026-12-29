/**
 * Song steps → seconds for everything that lays notes on a timeline (#1828).
 *
 * A song without tempo events is timed as it always was, by multiplying with
 * the step length each renderer works out for itself: `uniformStepTiming` is
 * that arithmetic and nothing else, so its renders stay bit-identical. A song
 * with tempo events asks its tempo map for every step.
 */

import type { SongTempoMap } from '@/types/song';
import { createTempoMap, STEPS_PER_BEAT, type TempoMap } from './tempoMap';

export interface StepTiming {
    /** Seconds from the timeline's start to `step`, which may be fractional. */
    at(step: number): number;
    /** Seconds that `steps` steps from `step` on last. */
    span(step: number, steps: number): number;
    /** Tempo at `step`. */
    bpmAt(step: number): number;
}

/** What a map timing is made from. */
export interface MapTimingSource {
    tempo: number;
    tempoMap: SongTempoMap;
    /** Song step the timeline begins on. */
    fromStep: number;
}

export function uniformStepTiming(stepSeconds: number, tempo: number): StepTiming {
    return {
        at: (step) => step * stepSeconds,
        span: (_step, steps) => steps * stepSeconds,
        bpmAt: () => tempo,
    };
}

export function tempoMapTiming(map: TempoMap, fromStep = 0): StepTiming {
    const start = map.beatToSeconds(fromStep / STEPS_PER_BEAT);
    const at = (step: number) => map.beatToSeconds((fromStep + step) / STEPS_PER_BEAT) - start;
    return {
        at,
        span: (step, steps) => at(step + steps) - at(step),
        bpmAt: (step) => map.bpmAt((fromStep + step) / STEPS_PER_BEAT),
    };
}

/** The timing source of a song, or undefined when its tempo never changes. */
export function mapTimingSource(tempo: number, tempoMap: SongTempoMap | null | undefined, fromStep = 0): MapTimingSource | undefined {
    return tempoMap && tempoMap.tempo.length > 0 ? { tempo, tempoMap, fromStep } : undefined;
}

export function stepTimingOf(source: MapTimingSource): StepTiming {
    return tempoMapTiming(createTempoMap(source), source.fromStep);
}

/** Seconds each of `steps` steps starts at, and the end of the last: a timing for a worker. */
export function stepTimeTable(timing: StepTiming, steps: number): Float64Array {
    return Float64Array.from({ length: steps + 1 }, (_, step) => timing.at(step));
}

/** Where a step sits with swing: an odd one (by the clock's parity) late by half the swing. */
export function swungStep(step: number, parity: number, swing: number): number {
    return (parity & 1) === 1 ? step + swing / 2 : step;
}
