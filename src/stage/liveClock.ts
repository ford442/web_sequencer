/**
 * The transport's clock → a time on the straight stage timeline.
 *
 * Playing live, steps swing and the loudspeaker is behind `currentTime`. The
 * step handler publishes each step with the audio time it sounds at; from that
 * and the output clock this says which moment of the timeline is being heard.
 */
import type { PlayheadRun } from '@/sequencer/transportPlayhead';
import { secondsAt, type StageTimeline } from './timeline';

/** Past this many steps without a new one, the transport is late or gone: hold still. */
const MAX_AHEAD_STEPS = 2;
/** Output latency is never longer than this many steps back; it bounds the walk. */
const MAX_BEHIND_STEPS = 16;

/** How long step `absStep` lasts: even steps give what odd ones lose (`clock-processor.ts`). */
function stepLength(absStep: number, stepSeconds: number, swing: number): number {
  return stepSeconds * (absStep % 2 === 0 ? 1 + swing / 2 : 1 - swing / 2);
}

/**
 * Steps heard since PLAY, fractional: the straight-grid position of the sound
 * leaving the speaker at `heardAt` (AudioContext time).
 */
export function heardStep(run: PlayheadRun, heardAt: number, stepSeconds: number, swing: number): number {
  let step = run.absStep;
  let start = run.audioTime;
  while (heardAt < start && step > 0 && run.absStep - step < MAX_BEHIND_STEPS) {
    step--;
    start -= stepLength(step, stepSeconds, swing);
  }
  while (step - run.absStep < MAX_AHEAD_STEPS) {
    const length = stepLength(step, stepSeconds, swing);
    if (heardAt < start + length) return step + Math.max(0, (heardAt - start) / length);
    start += length;
    step++;
  }
  return step;
}

/** Seconds on a timeline of `totalSteps`: the song position on the linear player, else the loop's phase. */
export function stageTime(run: PlayheadRun, heardAt: number, stepSeconds: number, swing: number, timeline: Pick<StageTimeline, 'totalSteps' | 'stepSeconds' | 'time'>): number {
  const step = heardStep(run, heardAt, stepSeconds, swing);
  if (run.songStep !== null) return secondsAt(timeline, Math.max(0, run.songStep + (step - run.absStep)));
  return secondsAt(timeline, step % timeline.totalSteps);
}
