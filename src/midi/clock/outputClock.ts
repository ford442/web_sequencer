import { deriveStepLookaheadMs } from './stepLookahead';

/**
 * When a frame of an AudioContext is heard, on the `performance.now()` clock.
 *
 * `currentTime` runs ahead of the loudspeaker and moves a block (or several) at
 * a time, so two machines that agree on a `performance.now()` instant would
 * still start apart by the difference of their output latencies.
 * `getOutputTimestamp()` pairs the two clocks at the output itself.
 */
export interface OutputClock {
  /** AudioContext time of the frame heard at `ms`. */
  audioTimeAt(ms: number): number;
  /** When the frame at `audioTime` is heard. */
  heardAt(audioTime: number): number;
}

/** Older than this, a timestamp is from before a suspend. */
const STALE_MS = 1000;
/** More than any output latency; further off, the pair is not to be trusted. */
const MAX_LATENCY_SEC = 2;
/** For the clock worklet to be created and its first message to get there. */
const START_MARGIN_SEC = 0.02;

const latencyOf = (context: AudioContext): number => context.outputLatency || context.baseLatency || 0;

export function readOutputClock(context: AudioContext, now = performance.now()): OutputClock {
  let audio = context.currentTime - latencyOf(context);
  let dom = now;
  // Not in every context the app may be handed (test doubles, old WebKit).
  const stamp = (context as Partial<AudioContext>).getOutputTimestamp?.();
  if (stamp?.contextTime && stamp.performanceTime && now - stamp.performanceTime < STALE_MS) {
    const latency = context.currentTime - (stamp.contextTime + (now - stamp.performanceTime) / 1000);
    if (Math.abs(latency) < MAX_LATENCY_SEC) {
      audio = stamp.contextTime;
      dom = stamp.performanceTime;
    }
  }
  return {
    audioTimeAt: (ms) => audio + (ms - dom) / 1000,
    heardAt: (audioTime) => dom + (audioTime - audio) * 1000,
  };
}

/** The earliest audio time a clock started now can have its first step at. */
export function earliestStartTime(context: AudioContext): number {
  return context.currentTime + deriveStepLookaheadMs(context) / 1000 + START_MARGIN_SEC;
}

/** The earliest `performance.now()` a clock started now can have its first step heard at. */
export function earliestStart(context: AudioContext, clock: OutputClock): number {
  return clock.heardAt(earliestStartTime(context));
}

/** Measured: 0.2 s, and 1 s on a busy machine. */
const SETTLED_AFTER_SEC = 1.2;

/**
 * Whether an output has found its pace. While the browser fills the buffers of
 * a context that has just started, the time at which a frame is heard jumps by
 * up to tens of milliseconds, and a start planned then is off by as much.
 */
export function outputSettled(context: AudioContext): boolean {
  return context.currentTime >= SETTLED_AFTER_SEC;
}
