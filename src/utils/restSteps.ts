/**
 * ReBirth rest steps of a 303 part (`PartSequence.rests`), imported from an
 * RBS file or drawn by hand (Alt + click on an empty step): read one for the
 * scheduler, draw or remove one, drop them where a step is edited.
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

/** The tracks a hand-drawn rest goes on: the ones with a 303 route (BASS 2 always, SYNTH A / B on 303 waveforms). */
export const REST_TRACKS = ['partA', 'partB', 'bass2'] as const;
export type RestTrack = (typeof REST_TRACKS)[number];
export const isRestTrack = (track: string): track is RestTrack => (REST_TRACKS as readonly string[]).includes(track);

/** A hand-drawn rest: ReBirth's half-step note-off, at the velocity a new note's accent-free import gets. */
export const DRAWN_REST_VELOCITY = 0.8;
export const DRAWN_REST_LENGTH = 0.5;

/**
 * The pitch a new rest on step `index` takes: the nearest note before it
 * (wrapping round the pattern), as ReBirth keeps the last pitch typed on a
 * rest step, else `fallback`.
 */
export function drawnRestPitch(steps: readonly (Note | null)[], index: number, fallback: string): string {
    const n = steps.length;
    for (let k = 1; k <= n; k++) {
        const step = steps[(((index - k) % n) + n) % n];
        if (step?.note) return step.note;
    }
    return fallback;
}

/**
 * `seq` with a rest drawn on, or taken off, empty step `index`: a step that
 * has a rest loses it; an empty one gets a rest at `drawnRestPitch`. A step
 * with a note, or a step past the pattern, is left as it is. Drops `rests`
 * when no entry is left, as `dropRests` does.
 */
export function toggleDrawnRest(seq: PartSequence, index: number, fallback: string): PartSequence {
    if (index < 0 || index >= seq.steps.length || seq.steps[index]) return seq;
    if (seq.rests?.[index]) return dropRests(seq, index);
    const rests = Array.from({ length: seq.steps.length }, (_, i) => seq.rests?.[i] ?? null);
    rests[index] = { note: drawnRestPitch(seq.steps, index, fallback), velocity: DRAWN_REST_VELOCITY, length: DRAWN_REST_LENGTH };
    return { ...seq, rests };
}
