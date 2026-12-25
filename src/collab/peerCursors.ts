/**
 * Peer cursors (#1597 P3): each person tells the room what they are pointing
 * at or have focused, and sees what the others are on outlined in their colour.
 *
 * What can be shown is a step of the grid (`cursor`), or a control: a knob, a
 * clip of the arrangement, a cell of Song Mode. A control goes by an id made
 * from what the page already says about it:
 *
 *   knob:<panel>/<label>   any slider, by its panel (`data-collab-scope`) and label
 *   clip:<id>              `data-clip-id`
 *   cell:<row>:<measure>   `data-collab-id`
 *
 * Yjs-free and React-free: it reads the element under the pointer and marks a
 * peer's the way the playhead marks the current step (an attribute on the
 * element), so no component re-renders when a peer moves.
 */

import { MAX_CONTROL_LENGTH, samePresence } from './providers/presenceCodec';
import type { CollabCursor, CollabPresence } from './providers/types';

/** The part of a provider presence needs. */
export interface PresenceChannel {
    setPresence(presence: CollabPresence | null): void;
    presence(): ReadonlyMap<number, CollabPresence>;
    subscribe(listener: () => void): () => void;
}

/** Outline colours: as many as a room has people. */
export const PEER_COLORS = [
    '#f472b6', '#facc15', '#a78bfa', '#34d399', '#fb923c', '#60a5fa', '#a3e635', '#f87171',
] as const;

/** The colour `clientId` has when nobody else wants it. */
export function peerColor(clientId: number): string {
    return PEER_COLORS[Math.abs(clientId) % PEER_COLORS.length];
}

/** A colour for each of `clientIds`, all different, and the same ones in every tab that names the same people. */
export function peerColors(clientIds: Iterable<number>): Map<number, string> {
    const out = new Map<number, string>();
    const taken = new Set<number>();
    for (const id of [...new Set(clientIds)].sort((a, b) => a - b)) {
        let slot = Math.abs(id) % PEER_COLORS.length;
        while (taken.has(slot) && taken.size < PEER_COLORS.length) slot = (slot + 1) % PEER_COLORS.length;
        taken.add(slot);
        out.set(id, PEER_COLORS[slot]);
    }
    return out;
}

const STEP_SELECTOR = '.svg-step[data-row][data-step]';
const CONTROL_SELECTOR = '[data-collab-id], [data-clip-id], [role="slider"]';
export const PEER_CURSOR_ATTR = 'data-peer-cursor';
/** Elements come and go (a track is selected, a view opened) without a peer moving. */
const REMARK_MS = 1000;

/** The grid cell `target` is in, or null. */
export function cursorAt(target: EventTarget | null): CollabCursor | null {
    if (!(target instanceof Element)) return null;
    const step = target.closest(STEP_SELECTOR);
    if (!step) return null;
    const row = step.getAttribute('data-row');
    const index = Number(step.getAttribute('data-step'));
    return row && Number.isInteger(index) && index >= 0 ? { row, step: index } : null;
}

function controlId(el: Element): string | null {
    const id = el.getAttribute('data-collab-id');
    if (id) return id;
    const clip = el.getAttribute('data-clip-id');
    if (clip) return `clip:${clip}`;
    // A knob under automation says so at the end of its label.
    const label = el.getAttribute('aria-label')?.replace(/ \(automated\)$/, '');
    if (!label) return null;
    return `knob:${el.closest('[data-collab-scope]')?.getAttribute('data-collab-scope') ?? ''}/${label}`;
}

/** The control `target` is in, or null. */
export function controlAt(target: EventTarget | null): string | null {
    const el = target instanceof Element ? target.closest(CONTROL_SELECTOR) : null;
    const id = el && controlId(el);
    return id && id.length <= MAX_CONTROL_LENGTH ? id : null;
}

/** Presence for a pointer or focus on `target`; null when it is on nothing worth showing. */
function presenceAt(target: EventTarget | null): CollabPresence | null {
    const cursor = cursorAt(target);
    if (cursor) return { cursor };
    const control = controlAt(target);
    return control ? { cursor: null, control } : null;
}

const NOWHERE: CollabPresence = { cursor: null };

/** The elements peers are on. Compares attributes and never builds a selector: what is looked for came from a peer. */
function findElements(root: ParentNode, presence: ReadonlyMap<number, CollabPresence>): Map<Element, number> {
    const found = new Map<Element, number>();
    const steps = new Map<string, number>();
    const controls = new Map<string, number>();
    for (const [clientId, { cursor, control }] of presence) {
        if (cursor) steps.set(`${cursor.step} ${cursor.row}`, clientId);
        else if (control) controls.set(control, clientId);
    }
    if (steps.size > 0) {
        for (const el of root.querySelectorAll(STEP_SELECTOR)) {
            const key = `${el.getAttribute('data-step')} ${el.getAttribute('data-row')}`;
            const clientId = steps.get(key);
            if (clientId === undefined) continue;
            found.set(el, clientId);
            steps.delete(key);
        }
    }
    if (controls.size > 0) {
        const matches = new Map<string, Element[]>();
        for (const el of root.querySelectorAll(CONTROL_SELECTOR)) {
            const id = controlId(el);
            if (id && controls.has(id)) matches.set(id, [...(matches.get(id) ?? []), el]);
        }
        // Two sliders of the same name: better none than the wrong one.
        for (const [id, elements] of matches) if (elements.length === 1) found.set(elements[0], controls.get(id)!);
    }
    return found;
}

export interface PeerCursorOptions {
    root?: Document;
    /** Colour of a peer, when the room gives each its own. */
    colorOf?: (clientId: number) => string;
}

/**
 * Sends what this tab is on to `channel` and outlines what the peers are on in
 * the document. Returns the function that stops both and clears the marks.
 */
export function bindPeerCursors(channel: PresenceChannel, options: PeerCursorOptions = {}): () => void {
    const { root = document, colorOf = peerColor } = options;
    let marked = new Map<Element, string>();
    let local = NOWHERE;

    const setLocal = (presence: CollabPresence) => {
        if (samePresence(local, presence)) return;
        local = presence;
        channel.setPresence(presence);
    };

    const render = () => {
        const next = new Map<Element, string>();
        for (const [el, clientId] of findElements(root, channel.presence())) {
            const color = colorOf(clientId);
            const mark = `${clientId} ${color}`;
            next.set(el, mark);
            if (marked.get(el) === mark) continue;
            el.setAttribute(PEER_CURSOR_ATTR, String(clientId));
            (el as HTMLElement | SVGElement).style?.setProperty('--peer-color', color);
        }
        for (const el of marked.keys()) {
            if (next.has(el)) continue;
            el.removeAttribute(PEER_CURSOR_ATTR);
            (el as HTMLElement | SVGElement).style?.removeProperty('--peer-color');
        }
        marked = next;
    };

    const onPointerOver = (e: Event) => {
        // A knob being turned keeps the focus while the pointer is anywhere.
        setLocal(presenceAt(e.target) ?? presenceAt(root.activeElement) ?? NOWHERE);
    };
    const onPointerOut = (e: Event) => {
        // Left the window.
        if ((e as PointerEvent).relatedTarget === null) setLocal(NOWHERE);
    };
    const onFocusIn = (e: Event) => setLocal(presenceAt(e.target) ?? NOWHERE);

    root.addEventListener('pointerover', onPointerOver, true);
    root.addEventListener('pointerout', onPointerOut, true);
    root.addEventListener('focusin', onFocusIn, true);
    const unsubscribe = channel.subscribe(render);
    const remark = setInterval(() => {
        if (channel.presence().size > 0) render();
    }, REMARK_MS);
    render();

    return () => {
        root.removeEventListener('pointerover', onPointerOver, true);
        root.removeEventListener('pointerout', onPointerOut, true);
        root.removeEventListener('focusin', onFocusIn, true);
        clearInterval(remark);
        unsubscribe();
        marked.forEach((_mark, el) => {
            el.removeAttribute(PEER_CURSOR_ATTR);
            (el as HTMLElement | SVGElement).style?.removeProperty('--peer-color');
        });
        marked.clear();
        channel.setPresence(null);
    };
}
