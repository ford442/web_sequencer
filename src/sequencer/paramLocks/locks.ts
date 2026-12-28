/**
 * Parameter locks on a part's sequence: reads and edits, all pure. The data is
 * `PartSequence.locks`; the rules are in docs/automation.md ("Parameter locks").
 */

import type { AutomationTarget, LockLane, PartSequence, TrackKey } from '../../types';
import { TRACK_INSTRUMENT, isLockable, lockParam } from './knobScale';

/** Lock values by knob id. */
export type LockValues = Readonly<Record<string, number>>;

/** One lock on its own: what `PartSequence.locks` stores, spelled out. */
export interface ParamLock {
    step: number;
    target: AutomationTarget;
    parameter: string;
    /** Knob position, 0–1. */
    value: number;
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
const isValue = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

export function hasLocks(seq: PartSequence | null | undefined): boolean {
    if (!seq?.locks) return false;
    for (const param in seq.locks) if (seq.locks[param].values.some(isValue)) return true;
    return false;
}

/**
 * The knob position `lane` plays on `step`, or null where it plays none. A
 * smooth lane also covers the steps between two locks, inside the part's loop.
 */
export function lockValueAt(lane: LockLane, step: number, loopLength = lane.values.length): number | null {
    if (step < 0) return null;
    const { values } = lane;
    const here = values[step];
    if (isValue(here)) return clamp01(here);
    if (!lane.smooth) return null;
    let from = step - 1;
    while (from >= 0 && !isValue(values[from])) from--;
    const end = Math.min(loopLength, values.length);
    let to = step + 1;
    while (to < end && !isValue(values[to])) to++;
    if (from < 0 || to >= end) return null;
    const a = clamp01(values[from] as number);
    const b = clamp01(values[to] as number);
    return a + ((b - a) * (step - from)) / (to - from);
}

/** Every lock `step` plays with, smooth glides included; null when it has none. */
export function locksAt(seq: PartSequence | null | undefined, step: number, loopLength?: number): LockValues | null {
    if (!seq?.locks) return null;
    let out: Record<string, number> | null = null;
    for (const param in seq.locks) {
        const value = lockValueAt(seq.locks[param], step, loopLength);
        if (value !== null) (out ??= {})[param] = value;
    }
    return out;
}

/**
 * Which steps of a note of `length` on `step` hold locks, as offsets from it
 * ("0,2"); '' for none. What the grid marks: a string, so a step re-renders
 * only when its own marks change.
 */
export function lockMarks(locks: PartSequence['locks'], step: number, length = 1): string {
    if (!locks) return '';
    let out = '';
    for (let i = 0; i < length; i++) {
        for (const param in locks) {
            if (!isValue(locks[param].values[step + i])) continue;
            out += out ? `,${i}` : `${i}`;
            break;
        }
    }
    return out;
}

/** The part's locks one by one, by parameter then step. */
export function listLocks(track: TrackKey, seq: PartSequence): ParamLock[] {
    const target = TRACK_INSTRUMENT[track];
    const out: ParamLock[] = [];
    for (const [parameter, lane] of Object.entries(seq.locks ?? {})) {
        lane.values.forEach((value, step) => {
            if (isValue(value)) out.push({ step, target, parameter, value: clamp01(value) });
        });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Edits: each returns the sequence itself when nothing changes
// ---------------------------------------------------------------------------

function withLane(seq: PartSequence, param: string, lane: LockLane | null): PartSequence {
    const locks = { ...seq.locks };
    if (lane && lane.values.some(isValue)) locks[param] = lane;
    else delete locks[param];
    const { locks: _old, ...rest } = seq;
    return Object.keys(locks).length > 0 ? { ...rest, locks } : rest;
}

/** Lock `parameter` at `step → value` for every entry. An unknown parameter changes nothing. */
export function setLocks(track: TrackKey, seq: PartSequence, parameter: string, entries: Iterable<readonly [step: number, value: number]>): PartSequence {
    const instrument = TRACK_INSTRUMENT[track];
    const param = lockParam(instrument, parameter);
    if (!isLockable(instrument, param)) return seq;
    const lane = seq.locks?.[param];
    let values: (number | null)[] | null = null;
    for (const [step, value] of entries) {
        if (step < 0 || !Number.isInteger(step) || !Number.isFinite(value)) continue;
        const next = clamp01(value);
        if ((values ?? lane?.values)?.[step] === next) continue;
        if (!values) {
            values = [...(lane?.values ?? [])];
            while (values.length < seq.steps.length) values.push(null);
        }
        while (values.length <= step) values.push(null);
        values[step] = next;
    }
    return values ? withLane(seq, param, { ...lane, values }) : seq;
}

/** Take the locks off steps `low…high`, of one parameter or of all of them. */
export function clearLocks(seq: PartSequence, options: { low?: number; high?: number; parameter?: string } = {}): PartSequence {
    if (!seq.locks) return seq;
    const { low = 0, high = Infinity, parameter } = options;
    let next = seq;
    for (const [param, lane] of Object.entries(seq.locks)) {
        if (parameter !== undefined && param !== parameter) continue;
        if (!lane.values.some((v, step) => isValue(v) && step >= low && step <= high)) continue;
        next = withLane(next, param, { ...lane, values: lane.values.map((v, step) => (step >= low && step <= high ? null : v)) });
    }
    return next;
}

/** Whether `parameter`'s locks glide (`smooth`) or hold their step only. */
export function setLockSmooth(seq: PartSequence, parameter: string, smooth: boolean): PartSequence {
    const lane = seq.locks?.[parameter];
    if (!lane || !!lane.smooth === smooth) return seq;
    const { smooth: _old, ...rest } = lane;
    return withLane(seq, parameter, smooth ? { ...rest, smooth: true } : rest);
}

/**
 * The locks of `seq` laid out on `length` steps, `localStep(i)` being the step
 * of the part heard on step `i` (-1: a rest). Glides are written out, so the
 * result is stepped: a loop or clip boundary never bends one.
 */
export function layLocks(seq: PartSequence | null | undefined, length: number, localStep: (i: number) => number, loopLength?: number): PartSequence['locks'] {
    if (!seq?.locks) return undefined;
    const out: NonNullable<PartSequence['locks']> = {};
    for (const [param, lane] of Object.entries(seq.locks)) {
        const values = Array.from({ length }, (_, i) => lockValueAt(lane, localStep(i), loopLength));
        if (values.some(isValue)) out[param] = { values };
    }
    return Object.keys(out).length > 0 ? out : undefined;
}
