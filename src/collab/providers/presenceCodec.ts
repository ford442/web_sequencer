/**
 * Presence as it comes in from a peer (#1597 P3), shared by every provider:
 * copied field by field with a bound on each, so nothing a peer sends reaches
 * the UI unchecked. The bounds are listed in docs/collab.md (threat model).
 */

import type { CollabCursor, CollabPresence } from './types';

/** Longest row key a cursor may carry. */
export const MAX_ROW_LENGTH = 64;
/** Highest step index a cursor may carry. */
export const MAX_STEP = 4095;
/** Longest control id (`peerCursors.ts`) presence may carry. */
export const MAX_CONTROL_LENGTH = 128;
/** Longest name a peer may show. */
export const MAX_NAME_LENGTH = 32;

/** Control characters, and the bidi overrides that could reorder the text around a name. */
const UNPRINTABLE = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;

/** `name` as it may be shown: printable, single-spaced, at most MAX_NAME_LENGTH characters. */
export function cleanPeerName(name: string): string {
    const printable = name.slice(0, MAX_NAME_LENGTH * 8).replace(UNPRINTABLE, ' ').replace(/\s+/g, ' ').trim();
    return [...printable].slice(0, MAX_NAME_LENGTH).join('').trim();
}

function parseCursor(value: unknown): CollabCursor | null | undefined {
    if (value === null) return null;
    if (typeof value !== 'object') return undefined;
    const c = value as Record<string, unknown>;
    if (typeof c.row !== 'string' || c.row.length === 0 || c.row.length > MAX_ROW_LENGTH) return undefined;
    if (typeof c.step !== 'number' || !Number.isInteger(c.step) || c.step < 0 || c.step > MAX_STEP) return undefined;
    return { row: c.row, step: c.step };
}

/**
 * A peer's presence, or undefined when it is malformed. Unknown fields are
 * dropped, so a newer build can add some.
 */
export function parsePresence(value: unknown): CollabPresence | null | undefined {
    if (value === null) return null;
    if (typeof value !== 'object') return undefined;
    const v = value as Record<string, unknown>;
    const cursor = parseCursor(v.cursor ?? null);
    if (cursor === undefined) return undefined;
    const out: CollabPresence = { cursor };
    if (v.control !== undefined) {
        if (typeof v.control !== 'string' || v.control.length === 0 || v.control.length > MAX_CONTROL_LENGTH) return undefined;
        out.control = v.control;
    }
    if (v.name !== undefined) {
        if (typeof v.name !== 'string' || v.name.length > MAX_NAME_LENGTH * 2) return undefined;
        const name = cleanPeerName(v.name);
        if (name) out.name = name;
    }
    return out;
}

/** What this peer announces, as a copy with only the known fields. */
export function copyPresence(presence: CollabPresence | null): CollabPresence | null {
    return presence === null ? null : (parsePresence(presence) ?? null);
}

export function samePresence(a: CollabPresence | null, b: CollabPresence | null): boolean {
    if (a === null || b === null) return a === b;
    return a.control === b.control && a.name === b.name
        && a.cursor?.row === b.cursor?.row && a.cursor?.step === b.cursor?.step;
}
