/**
 * Photosensitivity limit. A scene-wide change of light may only come from this
 * list, so the picture cannot flash more often than {@link FLASHES_PER_SECOND}
 * whatever the pattern does (WCAG 2.3.1: three flashes in any one second).
 */
export const FLASHES_PER_SECOND = 3;

/** A little over a third of a second, so any one-second window holds three at most. */
const MIN_GAP_SECONDS = 1 / FLASHES_PER_SECOND + 0.01;

export interface StageFlash {
  t: number;
  /** 0–1. */
  power: number;
}

/**
 * Choose which hits flash: kicks first, then by velocity, then by time; each
 * chosen flash keeps every other one at least the gap away. The choice depends
 * on the whole song, never on when playback started, so a clip from bar 20
 * flashes where the full song does.
 */
export function pickFlashes(
  hits: readonly { t: number; velocity: number; drum: string }[],
  minGap = MIN_GAP_SECONDS,
): StageFlash[] {
  const order = [...hits].sort((a, b) =>
    Number(b.drum === 'kick') - Number(a.drum === 'kick') || b.velocity - a.velocity || a.t - b.t);
  // One bucket per gap: a clash can only be in the hit's own bucket or a neighbour.
  const taken = new Map<number, StageFlash>();
  for (const hit of order) {
    const bucket = Math.floor(hit.t / minGap);
    const clash = [bucket - 1, bucket, bucket + 1].some((b) => {
      const other = taken.get(b);
      return other !== undefined && Math.abs(other.t - hit.t) < minGap;
    });
    if (!clash) taken.set(bucket, { t: hit.t, power: hit.velocity * (hit.drum === 'kick' ? 1 : 0.7) });
  }
  return [...taken.values()].sort((a, b) => a.t - b.t);
}
