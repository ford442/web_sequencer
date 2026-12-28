/**
 * Parameter locks in a v1.1 song: `{ step, target, parameter, value }`, one per
 * lock, with the pattern they belong to (docs/automation.md, "Parameter locks").
 */

import type { PartSequence, Pattern } from '../../types';
import type { InstrumentKey } from '../../stores/instrumentStore';
import { INSTRUMENT_TRACK, isLockable, lockParam, lockableParams } from '../../sequencer/paramLocks/knobScale';
import { listLocks, setLockSmooth, setLocks } from '../../sequencer/paramLocks/locks';

/** The tracks whose steps can hold locks. */
export type AILockTarget = 'synthA' | 'synthB' | 'bass2' | 'kick' | 'snare' | 'closedHat' | 'openHat' | 'sampler';

/** One knob held at one position for the length of one step. */
export interface AIParamLock {
  /** Step of the pattern, from 0 */
  step: number;
  /** Track whose knob is locked */
  target: AILockTarget;
  /** Knob to lock */
  parameter: string;
  /** Knob position, 0-1 (not the 0-127 of automation lanes) */
  value: number;
  /** The parameter glides from lock to lock in this pattern instead of holding its step; one lock saying so is enough */
  smooth?: boolean;
  /** Sampler only: the bank (0-7) that holds the lock; defaults to 0 */
  bank?: number;
}

const SAMPLER_BANKS = 8;

/** Every parameter a lock can name, per target. */
export const AI_LOCK_PARAMETERS: Readonly<Record<AILockTarget, readonly string[]>> = Object.fromEntries(
  (Object.keys(INSTRUMENT_TRACK) as InstrumentKey[]).map((target) => [target, lockableParams(target)]),
) as Record<AILockTarget, string[]>;

const isTarget = (target: unknown): target is AILockTarget =>
  typeof target === 'string' && Object.prototype.hasOwnProperty.call(AI_LOCK_PARAMETERS, target);

/** The first problem in `locks`, or null. */
export function aiLockError(locks: unknown, steps: number, prefix: string): { field: string; message: string } | null {
  if (!Array.isArray(locks)) return { field: prefix, message: 'locks must be an array' };
  for (const [i, raw] of (locks as unknown[]).entries()) {
    const at = `${prefix}[${i}]`;
    if (!raw || typeof raw !== 'object') return { field: at, message: 'lock must be an object' };
    const lock = raw as Partial<Record<keyof AIParamLock, unknown>>;
    const { step, target, parameter, value, smooth, bank } = lock;
    if (typeof step !== 'number' || !Number.isInteger(step) || step < 0 || step >= steps) {
      return { field: `${at}.step`, message: `step must be an integer 0-${steps - 1}` };
    }
    if (!isTarget(target)) {
      return { field: `${at}.target`, message: `target must be one of: ${Object.keys(AI_LOCK_PARAMETERS).join(', ')}` };
    }
    if (typeof parameter !== 'string' || !isLockable(target, parameter)) {
      return { field: `${at}.parameter`, message: `${target} cannot lock ${JSON.stringify(parameter)}. Valid: ${AI_LOCK_PARAMETERS[target].join(', ')}` };
    }
    if (typeof value !== 'number' || !(value >= 0 && value <= 1)) {
      return { field: `${at}.value`, message: 'value must be a knob position 0-1' };
    }
    if (smooth !== undefined && typeof smooth !== 'boolean') {
      return { field: `${at}.smooth`, message: 'smooth must be true or false' };
    }
    if (bank !== undefined && (target !== 'sampler' || typeof bank !== 'number' || !Number.isInteger(bank) || bank < 0 || bank >= SAMPLER_BANKS)) {
      return { field: `${at}.bank`, message: `bank is an integer 0-${SAMPLER_BANKS - 1}, for the sampler only` };
    }
  }
  return null;
}

/** `pattern` with `locks` (validated) on its parts. */
export function withAILocks(pattern: Pattern, locks: readonly AIParamLock[] | undefined): Pattern {
  if (!locks?.length) return pattern;
  const next = { ...pattern, sampler: [...pattern.sampler] };
  const parts = next as Record<Exclude<keyof Pattern, 'sampler'>, PartSequence>;
  for (const { step, target, parameter, value, smooth, bank = 0 } of locks) {
    const track = INSTRUMENT_TRACK[target];
    const param = lockParam(target, parameter);
    const edit = (seq: PartSequence): PartSequence => {
      const locked = setLocks(track, seq, param, [[step, value]]);
      return smooth ? setLockSmooth(locked, param, true) : locked;
    };
    if (track === 'sampler') next.sampler[bank] = edit(next.sampler[bank]);
    else parts[track] = edit(parts[track]);
  }
  return next;
}

/** The locks of one part as AI locks, and how many lie past the song's `steps`. */
export function aiLocksOf(target: AILockTarget, seq: PartSequence, steps: number, bank?: number): { locks: AIParamLock[]; past: number } {
  const all = listLocks(INSTRUMENT_TRACK[target], seq);
  const locks = all.filter((lock) => lock.step < steps).map(({ step, parameter, value }): AIParamLock => ({
    step,
    target,
    parameter,
    value,
    ...(seq.locks?.[parameter]?.smooth ? { smooth: true } : {}),
    ...(bank ? { bank } : {}),
  }));
  return { locks, past: all.length - locks.length };
}
