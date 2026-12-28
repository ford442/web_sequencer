/**
 * The knob side of parameter locks: a knob move (panel, wheel, keys or a
 * mapped MIDI control) that belongs to a held step or to motion record goes
 * into the pattern instead of the patch.
 */

import { TRACK_KEYS } from '../../constants';
import type { TrackKey } from '../../types';
import type { InstrumentKey } from '../../stores/instrumentStore';
import { automationStore } from '../../stores/automationStore';
import { INSTRUMENT_TRACK, isLockable } from './knobScale';
import { lockHost } from './lockHost';
import { clearLocks, locksAt, setLocks, setLockSmooth } from './locks';
import { motionRecorder } from './motionRecorder';
import { stepHold } from './stepHold';

/**
 * Takes knob `param` of `instrument` turned to `value` (0–1) when a step is
 * held or motion record is on. True when it did: the patch stays as it is.
 */
export function captureKnob(instrument: InstrumentKey, param: string, value: number): boolean {
    const host = lockHost();
    if (!host || !isLockable(instrument, param)) return false;
    const track = INSTRUMENT_TRACK[instrument];
    const held = stepHold.use();
    if (held.length > 0) {
        const seq = host.sequence(track);
        const next = setLocks(track, seq, param, held.map(({ step }) => [step, value] as const));
        if (next !== seq) host.commit(track, next);
        return true;
    }
    // An armed parameter records into its automation lane, as it always has.
    if (automationStore.isParameterArmed(instrument, param)) return false;
    return motionRecorder.touch(track, param, value);
}

/** Where a held step has knob `param` locked: what the knob shows while it is held. */
export function heldLockValue(instrument: string | undefined, param: string): number | undefined {
    const held = stepHold.shown();
    if (held.length === 0 || !instrument || !(instrument in INSTRUMENT_TRACK)) return undefined;
    const track = INSTRUMENT_TRACK[instrument as InstrumentKey];
    const seq = lockHost()?.sequence(track);
    for (const { step } of held) {
        const value = locksAt(seq, step)?.[param];
        if (value !== undefined) return value;
    }
    return undefined;
}

/** The parts a held step's locks can be on: every part with locks there, the held rows first. */
function heldTracks(): TrackKey[] {
    const own = new Set(stepHold.shown().map((h) => h.track));
    return [...own, ...TRACK_KEYS.filter((key) => !own.has(key))];
}

export interface HeldLock { track: TrackKey; param: string; value: number; smooth: boolean }

/** The locks on the held steps (the first step's value where they differ). */
export function heldLocks(): HeldLock[] {
    const host = lockHost();
    const out: HeldLock[] = [];
    if (!host) return out;
    for (const track of heldTracks()) {
        for (const [param, lane] of Object.entries(host.sequence(track).locks ?? {})) {
            const held = stepHold.shown().find(({ step }) => typeof lane.values[step] === 'number');
            if (held) out.push({ track, param, value: lane.values[held.step] as number, smooth: !!lane.smooth });
        }
    }
    return out;
}

/** Take the locks off the held steps: one parameter's, or all of them. */
export function clearHeldLocks(only?: { track: TrackKey; param: string }): void {
    const host = lockHost();
    if (!host) return;
    for (const track of only ? [only.track] : heldTracks()) {
        const seq = host.sequence(track);
        let next = seq;
        for (const { step } of stepHold.shown()) next = clearLocks(next, { low: step, high: step, parameter: only?.param });
        if (next !== seq) host.commit(track, next);
    }
}

/** Take one parameter's locks off every step of its part. */
export function clearParamLocks(track: TrackKey, param: string): void {
    const host = lockHost();
    if (!host) return;
    const seq = host.sequence(track);
    const next = clearLocks(seq, { parameter: param });
    if (next !== seq) host.commit(track, next);
}

/** Take every lock off the pattern: all parts, all sampler banks. */
export function clearPatternLocks(): void {
    const host = lockHost();
    if (!host) return;
    const pattern = host.pattern();
    const next = { ...pattern };
    const changed: TrackKey[] = [];
    for (const key of TRACK_KEYS) {
        if (key === 'sampler') {
            if (!pattern.sampler.some((bank) => bank?.locks)) continue;
            next.sampler = pattern.sampler.map((bank) => (bank ? clearLocks(bank) : bank));
        } else {
            if (!pattern[key].locks) continue;
            next[key] = clearLocks(pattern[key]);
        }
        changed.push(key);
    }
    if (changed.length > 0) host.commitPattern(next, changed);
}

export function toggleLockSmooth(track: TrackKey, param: string): void {
    const host = lockHost();
    const seq = host?.sequence(track);
    if (!host || !seq) return;
    host.commit(track, setLockSmooth(seq, param, !seq.locks?.[param]?.smooth));
}

stepHold.onClear = () => clearHeldLocks();
