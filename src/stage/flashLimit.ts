/**
 * Photosensitivity limit. A scene-wide change of light may only come from this
 * list, so the picture cannot flash more often than {@link FLASHES_PER_SECOND}
 * whatever the pattern does (WCAG 2.3.1: three flashes in any one second).
 */
export const FLASHES_PER_SECOND = 3;

/** A little over a third of a second, so any one-second window holds three at most. */
const MIN_GAP_SECONDS = 1 / FLASHES_PER_SECOND + 0.01;

/**
 * The brightest STAGE may get on an HDR display, as a multiple of SDR white.
 * The finish shader holds to it whatever a scene adds up to. A scene-wide flash
 * gets none of the range above SDR white: it changes the light exactly as much
 * as it does on an SDR screen (`FINISH_WGSL`).
 */
export const HDR_PEAK = 4;

export interface StageFlash {
  t: number;
  /** 0–1. */
  power: number;
}

/**
 * Choose which hits flash: kicks first, then by velocity, then by time; each
 * chosen flash keeps every other one at least the gap away. The choice depends
 * on the whole song, never on when playback started, so a clip from bar 20
 * flashes where the full song does. With a `period` the end counts as next to
 * the start: live patterns loop, and so do clips on the sites they are posted to.
 */
export function pickFlashes(
  hits: readonly { t: number; velocity: number; drum: string }[],
  period = Infinity,
  minGap = MIN_GAP_SECONDS,
): StageFlash[] {
  const order = [...hits].sort((a, b) =>
    Number(b.drum === 'kick') - Number(a.drum === 'kick') || b.velocity - a.velocity || a.t - b.t);
  // One bucket per gap: a clash can only be in the hit's own bucket or a neighbour.
  const taken = new Map<number, StageFlash>();
  const lastBucket = Math.floor(period / minGap);
  for (const hit of order) {
    const bucket = Math.floor(hit.t / minGap);
    const near = [bucket - 1, bucket, bucket + 1];
    if (bucket <= 1) near.push(lastBucket - 1, lastBucket);
    if (bucket >= lastBucket - 1) near.push(0, 1);
    const clash = near.some((b) => {
      const other = taken.get(b);
      if (other === undefined) return false;
      const apart = Math.abs(other.t - hit.t);
      return Math.min(apart, period - apart) < minGap;
    });
    if (!clash) taken.set(bucket, { t: hit.t, power: hit.velocity * (hit.drum === 'kick' ? 1 : 0.7) });
  }
  return [...taken.values()].sort((a, b) => a.t - b.t);
}

/** By now a flash has faded: arriving this late in one shows no change of light. */
const FADED_SECONDS = 0.35;

/**
 * The same limit for what live playback shows, by the wall clock. The list
 * cannot know about a jump in the song, or STOP and PLAY pressed quickly; here
 * a flash too soon after the last one shown is left out. `flash` is the latest
 * one at `time`.
 */
export function createFlashGuard(): (flash: StageFlash | undefined, time: number, nowMs: number) => boolean {
  let shownAt = -Infinity;
  let current = NaN;
  let last = -Infinity;
  let allowed = true;
  return (flash, time, nowMs) => {
    const begins = flash !== undefined && time - flash.t < FADED_SECONDS && (flash.t !== current || time < last);
    current = flash?.t ?? NaN;
    last = time;
    if (begins) {
      allowed = nowMs - shownAt >= 1000 / FLASHES_PER_SECOND;
      if (allowed) shownAt = nowMs;
    }
    return allowed;
  };
}
