/**
 * Rest steps of an RBS-imported 303 part (`PartSequence.rests`): read one for
 * the scheduler, drop them where a step is edited.
 */

import type { Note, PartSequence, RestStep } from '../types';

/** The rest step at `index`, only while the step itself is empty. */
export function restStepAt(seq: PartSequence, index: number): RestStep | null {
    const rest = seq.rests?.[index];
    if (!rest || seq.steps[index]) return null;
    return rest;
}

/** A rest as the note it would be, for the per-step param builders (pitch, velocity, length). */
export function restAsNote(rest: RestStep): Note {
    return { note: rest.note, velocity: rest.velocity, length: rest.length };
}

/**
 * `seq` without the rest data of steps `low..high` (inclusive): an edited step
 * is the user's now, not ReBirth's. Returns `seq` itself when there is nothing
 * to drop, and drops `rests` when no entry is left.
 */
export function dropRests(seq: PartSequence, low: number, high: number = low): PartSequence {
    const rests = seq.rests;
    if (!rests) return seq;
    let changed = false;
    for (let i = Math.max(0, low); i <= high && i < rests.length; i++) changed ||= rests[i] != null;
    if (!changed) return seq;
    const next = rests.slice();
    for (let i = Math.max(0, low); i <= high && i < next.length; i++) next[i] = null;
    if (next.some((r) => r != null)) return { ...seq, rests: next };
    const out = { ...seq };
    delete out.rests;
    return out;
}
