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

/** The song played on from one of its steps, one step at a time: where it is and when. */
export class SongWalk {
  absStep: number;
  pos: number;
  /** Seconds to add to the map's time of a song step here: what the repeats so far took. */
  origin = 0;
  private readonly input: Omit<ClockPlanInput, 'steps'>;

  constructor(input: Omit<ClockPlanInput, 'steps'>) {
    this.input = input;
    this.absStep = input.absStep;
    this.pos = input.pos;
  }

  songSeconds(step: number): number {
    return this.input.map.beatToSeconds(step / STEPS_PER_BEAT);
  }

  /** Seconds of this step, swung. Only differences mean anything. */
  get seconds(): number {
    return this.origin + this.songSeconds(swungStep(this.pos, this.absStep, this.input.swing));
  }

  /** On to the next step. Returns whether the song jumped back to get there. */
  advance(): boolean {
    const next = nextSongStep(this.pos, songWrapAt(this.input.arrangement, this.pos, this.input.open));
    const jumped = next !== this.pos + 1;
    if (jumped) this.origin += this.songSeconds(this.pos + 1) - this.songSeconds(next);
    this.pos = next;
    this.absStep++;
    return jumped;
  }
}

export function buildClockPlan({ steps = PLAN_STEPS, ...input }: ClockPlanInput): ClockPlan {
  const { absStep } = input;
  const walk = new SongWalk(input);
  const first = walk.seconds;
  const times = new Float64Array(steps + 1);
  // Between two jumps the song position goes up with the count.
  const stretches = [{ absStep, pos: walk.pos, origin: walk.origin }];
  for (let i = 1; i <= steps; i++) {
    if (walk.advance()) stretches.push({ absStep: walk.absStep, pos: walk.pos, origin: walk.origin });
    times[i] = walk.seconds - first;
  }
  const stretchAt = (abs: number) => {
    let i = stretches.length - 1;
    while (i > 0 && stretches[i].absStep > abs) i--;
    return stretches[i];
  };
  return {
    absStep,
    times,
    straightAt(abs) {
      const s = stretchAt(abs);
      return s.origin + walk.songSeconds(s.pos + abs - s.absStep) - first;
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
