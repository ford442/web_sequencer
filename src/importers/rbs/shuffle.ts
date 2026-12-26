/**
 * ReBirth shuffle ↔ Hyphon song swing.
 *
 * ReBirth's GLOB chunk stores shuffle as 0–127 with 0 = straight. Its step
 * clock delays the second 16th of each 8th note (96 ticks) by `shuffle / 6`
 * ticks, so 127 puts it at 72 % of the pair. Only patterns with their shuffle
 * flag set are moved. Hyphon song swing is an MPC-style percent, 0–100 with
 * 50 = straight. This is the only place the units convert;
 * `RawRbsData.project.swing` is always song percent.
 */

export const RBS_SHUFFLE_NEUTRAL = 0;
const RBS_SHUFFLE_MAX = 127;
const SWING_STRAIGHT = 50;
/** Shuffle units per swing percent: 96 ticks / 100 × 6. */
const SHUFFLE_PER_PERCENT = 5.76;

/** ReBirth GLOB shuffle (0–127, 0 = none) → song swing percent (50 = straight). */
export function rbsShuffleToSwingPercent(shuffle: number): number {
  if (!Number.isFinite(shuffle)) return SWING_STRAIGHT;
  const clamped = Math.max(0, Math.min(RBS_SHUFFLE_MAX, shuffle));
  return SWING_STRAIGHT + clamped / SHUFFLE_PER_PERCENT;
}

/** Song swing percent (50 = straight) → ReBirth GLOB shuffle (0–127, 0 = none). */
export function swingPercentToRbsShuffle(percent: number | undefined): number {
  if (percent === undefined || !Number.isFinite(percent)) return RBS_SHUFFLE_NEUTRAL;
  const shuffle = Math.round((percent - SWING_STRAIGHT) * SHUFFLE_PER_PERCENT);
  return Math.max(0, Math.min(RBS_SHUFFLE_MAX, shuffle));
}
