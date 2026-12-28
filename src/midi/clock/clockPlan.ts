/**
 * When the clock's next steps fall in a song whose tempo changes (#1828): the
 * song position is walked ahead, loop braces and song end included, and every
 * step is timed by the tempo map. The clock worklet counts through the result,
 * so tempo changes land at audio-clock times and not when a message arrives.
 * Pure: `songClock.ts` decides when a plan is made and hands it over.
 */
import { nextSongStep, songWrapAt } from '@/arrangement/songPosition';
import { swungStep } from '@/arrangement/stepTiming';
import { STEPS_PER_BEAT, type TempoMap } from '@/arrangement/tempoMap';
import type { Arrangement } from '@/types/song';

/** Steps a plan reaches ahead: 16 bars of 4/4. */
export const PLAN_STEPS = 256;

export interface ClockPlan {
  /** Absolute step (steps since PLAY) of `times[0]`. */
  readonly absStep: number;
  /** Seconds from step `absStep` to each step after it, swing included. */
  readonly times: Float64Array;
  /** Seconds from step `absStep` to a (fractional) absolute step as it falls without swing. */
  straightAt(absStep: number): number;
  /** Song step the plan expects at an absolute step, or null outside it. */
  songStepAt(absStep: number): number | null;
}

export interface ClockPlanInput {
  map: TempoMap;
  arrangement: Arrangement;
  /** Song step that absolute step `absStep` plays. */
  pos: number;
  absStep: number;
  /** A recording that may run past the last clip. */
  open?: boolean;
  /** Clock swing, 0–1. */
  swing: number;
  steps?: number;
}

/** A stretch of the run in which the song position goes up one at a time. */
interface Stretch {
  absStep: number;
  pos: number;
  /** Seconds of the run (from the plan's first step, unswung) that `pos` falls on. */
  seconds: number;
}

export function buildClockPlan({ map, arrangement, pos, absStep, open = false, swing, steps = PLAN_STEPS }: ClockPlanInput): ClockPlan {
  const songSeconds = (step: number) => map.beatToSeconds(step / STEPS_PER_BEAT);
  const stretches: Stretch[] = [{ absStep, pos, seconds: 0 }];
  const stretchAt = (abs: number): Stretch => {
    let i = stretches.length - 1;
    while (i > 0 && stretches[i].absStep > abs) i--;
    return stretches[i];
  };
  const secondsIn = (s: Stretch, songStep: number) => s.seconds + songSeconds(songStep) - songSeconds(s.pos);

  const times = new Float64Array(steps + 1);
  let current = stretches[0];
  const first = secondsIn(current, swungStep(pos, absStep, swing));
  for (let i = 1, at = pos; i <= steps; i++) {
    const next = nextSongStep(at, songWrapAt(arrangement, at, open));
    const abs = absStep + i;
    if (next !== at + 1) {
      current = { absStep: abs, pos: next, seconds: secondsIn(current, at + 1) };
      stretches.push(current);
    }
    at = next;
    times[i] = secondsIn(current, swungStep(at, abs, swing)) - first;
  }
  return {
    absStep,
    times,
    straightAt(abs) {
      const s = stretchAt(abs);
      return secondsIn(s, s.pos + abs - s.absStep) - first;
    },
    songStepAt(abs) {
      if (abs < absStep || abs > absStep + steps) return null;
      const s = stretchAt(abs);
      return s.pos + abs - s.absStep;
    },
  };
}

/** Seconds step `absStep` lasts in `plan`, or null when the plan does not time it. */
export function plannedStepSeconds(plan: Pick<ClockPlan, 'absStep' | 'times'> | null, absStep: number): number | null {
  if (!plan) return null;
  const i = absStep - plan.absStep;
  return i >= 0 && i + 1 < plan.times.length ? plan.times[i + 1] - plan.times[i] : null;
}
