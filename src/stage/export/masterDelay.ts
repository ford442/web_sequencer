/**
 * How late the master chain puts the sound out. Its compressor and limiter look
 * ahead, so the bounced master is some 12 ms behind the steps it plays: most of
 * a frame at 60 fps. The dry sum has no such delay, so the lag at which the two
 * agree best is the chain's.
 */

/** Longest delay looked for, in samples (43 ms at 48 kHz). */
const MAX_DELAY = 2048;
/** How much sound is compared, at the loudest place of the song. */
const WINDOW = 32768;
/** Below this the two do not resemble each other, and nothing is assumed. */
const MIN_AGREEMENT = 0.3;

export function masterDelay(dry: Float32Array, master: Float32Array): number {
  let start = 0;
  let loudest = 0;
  for (let at = 0; at < dry.length; at += WINDOW / 2) {
    let energy = 0;
    for (const v of dry.subarray(at, at + WINDOW)) energy += v * v;
    if (energy > loudest) {
      loudest = energy;
      start = at;
    }
  }
  if (loudest < 1e-6) return 0;
  const a = dry.subarray(start, start + WINDOW);
  const at = (lag: number): { sum: number; energy: number } => {
    const b = master.subarray(start + lag, start + lag + a.length);
    let sum = 0;
    let energy = 0;
    for (let i = 0; i < b.length; i++) {
      sum += a[i] * b[i];
      energy += b[i] * b[i];
    }
    return { sum, energy };
  };
  let best = 0;
  let bestSum = 0;
  for (let lag = 0; lag <= MAX_DELAY; lag++) {
    const { sum } = at(lag);
    if (sum > bestSum) {
      bestSum = sum;
      best = lag;
    }
  }
  return bestSum > MIN_AGREEMENT * Math.sqrt(loudest * at(best).energy) ? best : 0;
}
