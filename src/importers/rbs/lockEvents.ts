/**
 * Parameter locks → ReBirth. A ReBirth pattern has no per-step knobs; its song
 * does, as TRAK events. So in a song export each locked step of a TB-303 part
 * moves the knob on that step of every bar playing the pattern, and the step
 * after moves it back to where the song has it.
 */

import type { PartSequence } from '../../types';
import { hasLocks, lockValueAt } from '../../sequencer/paramLocks/locks';
import type { Tb303DeviceParams } from './iffBuilder';
import type { RbsTrakEvent } from './types';
import { TICKS_PER_BAR, TICKS_PER_STEP } from './types';
import { TB303_TRAK_CONTROLLER } from './trakControllers';

const CONTROLLERS: Readonly<Record<string, { id: number; knob: keyof Tb303DeviceParams }>> = {
  filterCutoff: { id: TB303_TRAK_CONTROLLER.CUTOFF, knob: 'cutoff' },
  cutoff: { id: TB303_TRAK_CONTROLLER.CUTOFF, knob: 'cutoff' },
  filterResonance: { id: TB303_TRAK_CONTROLLER.RESONANCE, knob: 'resonance' },
  resonance: { id: TB303_TRAK_CONTROLLER.RESONANCE, knob: 'resonance' },
  envMod: { id: TB303_TRAK_CONTROLLER.ENVMOD, knob: 'envMod' },
  decay: { id: TB303_TRAK_CONTROLLER.DECAY, knob: 'decay' },
  accent: { id: TB303_TRAK_CONTROLLER.ACCENT, knob: 'accent' },
};
const PATTERN_STEPS = 16;

/** One TB-303 of the export. */
export interface LockedTb303 {
  trackIndex: number;
  /** Its pattern slots, cut to the song's step count. */
  slots: readonly (PartSequence | null)[];
  /** The slot each bar plays. */
  bars: readonly (number | null | undefined)[];
  /** The knobs the file's device chunk holds. */
  knobs: Tb303DeviceParams;
}

/** `events` with the locks of `devices` written over them. `halve`: 32-step patterns export at half length. */
export function withLockEvents(events: RbsTrakEvent[], devices: readonly LockedTb303[], halve: boolean): RbsTrakEvent[] {
  let out = events;
  for (const device of devices) {
    if (!device.slots.some(hasLocks)) continue;
    const params = new Set(device.slots.flatMap((seq) => Object.keys(seq?.locks ?? {})));
    for (const param of params) {
      const controller = Object.prototype.hasOwnProperty.call(CONTROLLERS, param) ? CONTROLLERS[param] : undefined;
      if (controller) out = writeParam(out, device, param, controller.id, device.knobs[controller.knob] ?? 64, halve);
    }
  }
  return out;
}

function writeParam(events: RbsTrakEvent[], device: LockedTb303, param: string, controllerId: number, patch: number, halve: boolean): RbsTrakEvent[] {
  const { trackIndex } = device;
  const own = events
    .filter((ev) => ev.trackIndex === trackIndex && ev.controllerId === controllerId)
    .sort((a, b) => a.absoluteTicks - b.absoluteTicks);
  const event = (absoluteTicks: number, value: number): RbsTrakEvent =>
    ({ deltaTicks: 0, absoluteTicks, trackIndex, controllerId, value, eventKind: 'paramChange' });
  /** Where the song has the knob at `tick`, locks aside. */
  const songValue = (tick: number) => own.filter((ev) => ev.absoluteTicks <= tick).at(-1)?.value ?? patch;

  const written: RbsTrakEvent[] = [];
  const covered: Array<[from: number, to: number]> = [];
  device.bars.forEach((slot, bar) => {
    const seq = slot === null || slot === undefined ? null : device.slots[slot];
    const lane = seq?.locks?.[param];
    if (!seq || !lane) return;
    const halved = halve && seq.steps.length === PATTERN_STEPS * 2;
    const ticks = halved ? TICKS_PER_STEP / 2 : TICKS_PER_STEP;
    for (let step = 0; step < Math.min(seq.steps.length, halved ? PATTERN_STEPS * 2 : PATTERN_STEPS); step++) {
      const value = lockValueAt(lane, step, seq.steps.length);
      if (value === null) continue;
      const from = bar * TICKS_PER_BAR + step * ticks;
      written.push(event(from, Math.round(value * 127)));
      covered.push([from, from + ticks]);
    }
  });
  if (written.length === 0) return events;
  const lockedAt = new Set(covered.map(([from]) => from));
  const end = device.bars.length * TICKS_PER_BAR;
  for (const [, to] of covered) {
    if (!lockedAt.has(to) && to < end) written.push(event(to, songValue(to)));
  }
  const replaced = new Set(own.filter((ev) => covered.some(([from, to]) => ev.absoluteTicks >= from && ev.absoluteTicks <= to)));
  return [...events.filter((ev) => !replaced.has(ev)), ...written];
}

/** What the file does not carry of the song's locks, for the export report. */
export function lockWarnings(
  parts: Readonly<Record<string, readonly (PartSequence | null | undefined)[]>>,
  tb303Parts: readonly string[],
  songMode: boolean,
): string[] {
  const lost = new Set<string>();
  for (const [name, slots] of Object.entries(parts)) {
    for (const seq of slots) {
      if (!seq || !hasLocks(seq)) continue;
      for (const param of Object.keys(seq.locks ?? {})) {
        if (songMode && tb303Parts.includes(name) && Object.prototype.hasOwnProperty.call(CONTROLLERS, param)) continue;
        lost.add(`${name} ${param}`);
      }
    }
  }
  if (lost.size === 0) return [];
  const why = songMode
    ? 'ReBirth records only the TB-303 cutoff, resonance, env mod, decay and accent per step'
    : 'a ReBirth pattern holds no knob moves; a song-mode export writes the TB-303 ones';
  return [`Parameter locks not exported (${why}): ${[...lost].join(', ')}.`];
}
