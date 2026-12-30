import { transportClockController } from './TransportClockController';

interface Waiting {
  readonly audioTime: number;
  readonly run: number;
  readonly fn: () => void;
}

/** What has not run yet, per context, in audio-time order (equal times in the order they came). */
const waiting = new WeakMap<BaseAudioContext, Waiting[]>();

/** Run everything up to `audioTime`, oldest first; what a stopped run left is dropped. */
function runThrough(queue: Waiting[], audioTime: number): void {
  while (queue.length > 0 && queue[0].audioTime <= audioTime) {
    const next = queue.shift()!;
    if (transportClockController.runId === next.run) next.fn();
  }
}

/**
 * Run UI work when the audio clock reaches `audioTime` — a step's audible
 * time — rather than when the clock posted the step, which is up to
 * STEP_LOOKAHEAD_MS earlier (#1344 P5). Runs now if that time has come; is
 * dropped if the transport stopped or restarted in between, so a playhead
 * never paints after STOP.
 *
 * Calls run in audio-time order. A busy main thread (and a clock that moves in
 * jumps, as WebKit's does) can make a later step due while an earlier step's
 * timer still waits; that one runs first, or the playhead would step backwards.
 */
export function scheduleAtAudioTime(context: BaseAudioContext, audioTime: number, fn: () => void): void {
  let queue = waiting.get(context);
  if (!queue) waiting.set(context, (queue = []));
  let at = queue.length;
  while (at > 0 && queue[at - 1].audioTime > audioTime) at--;
  queue.splice(at, 0, { audioTime, run: transportClockController.runId, fn });

  const delayMs = (audioTime - context.currentTime) * 1000;
  if (!(delayMs > 1)) {
    runThrough(queue, audioTime);
    return;
  }
  setTimeout(() => runThrough(queue, audioTime), delayMs);
}
