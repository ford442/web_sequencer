/** The names the `.rbs` export warnings use for Hyphon's parts. */

import type { TrackKey } from '../../constants/appDefaults';
import type { AutomationTarget } from '../../types';

export const PART_LABELS: Record<TrackKey, string> = {
  partA: 'SYNTH A',
  partB: 'SYNTH B',
  bass2: 'BASS 2',
  kick: 'KICK',
  snare: 'SNARE',
  closedHat: 'CLOSED HAT',
  openHat: 'OPEN HAT',
  sampler: 'SAMPLER',
};

const TARGET_PARTS: Partial<Record<AutomationTarget, string>> = {
  synthA: PART_LABELS.partA,
  synthB: PART_LABELS.partB,
  bass2: PART_LABELS.bass2,
  kick: PART_LABELS.kick,
  snare: PART_LABELS.snare,
  closedHat: PART_LABELS.closedHat,
  openHat: PART_LABELS.openHat,
  sampler: PART_LABELS.sampler,
  master: 'MASTER',
  wam: 'PLUGIN',
};

export function laneTargetLabel(target: AutomationTarget): string {
  return TARGET_PARTS[target] ?? `SAMPLER ${Number(target.replace('sampler', '')) + 1}`;
}
