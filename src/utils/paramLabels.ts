/** Names for automation targets and parameters, as the panels print them. */

import type { AutomationTarget } from '../types/automation'

const TARGET_LABELS: Partial<Record<AutomationTarget, string>> = {
  synthA: 'SYNTH A', synthB: 'SYNTH B', bass2: 'BASS 2', kick: 'KICK', snare: 'SNARE',
  closedHat: 'CL HAT', openHat: 'OP HAT', sampler: 'SAMPLER', master: 'MASTER',
}

export const targetLabel = (target: AutomationTarget): string => TARGET_LABELS[target] ?? target.toUpperCase()

/** `filterCutoff` → `FILTER CUTOFF`. */
export const paramLabel = (param: string): string => param.replace(/([A-Z])/g, ' $1').toUpperCase()
