/**
 * Peer cursors on the step grid (#1597 P3, first presence slice): each tab
 * tells the room which step it is pointing at or has focused, and shows the
 * other tabs' steps with an outline in that peer's colour.
 *
 * Yjs-free and React-free: it reads the step under the pointer from the
 * grid's `data-row` / `data-step` attributes and marks a peer's step the way
 * the playhead marks the current one (an attribute on the step element), so
 * no grid component re-renders when a peer moves.
 */

import type { CollabCursor, CollabPresence } from './providers/types';

/** The part of a provider presence needs. */
export interface PresenceChannel {
    setPresence(presence: CollabPresence | null): void;
    presence(): ReadonlyMap<number, CollabPresence>;
    subscribe(listener: () => void): () => void;
}

/** Outline colours, picked per peer from its doc client id. */
export const PEER_COLORS = ['#f472b6', '#facc15', '#a78bfa', '#34d399', '#fb923c', '#60a5fa'] as const;

export function peerColor(clientId: number): string {
    return PEER_COLORS[Math.abs(clientId) % PEER_COLORS.length];
}

const STEP_SELECTOR = '.svg-step[data-row][data-step]';
export const PEER_CURSOR_ATTR = 'data-peer-cursor';

/** The grid cell `target` is in, or null. */
export function cursorAt(target: EventTarget | null): CollabCursor | null {
    if (!(target instanceof Element)) return null;
    const step = target.closest(STEP_SELECTOR);
    if (!step) return null;
    const row = step.getAttribute('data-row');
    const index = Number(step.getAttribute('data-step'));
    return row && Number.isInteger(index) && index >= 0 ? { row, step: index } : null;
}

function stepElement(root: ParentNode, cursor: CollabCursor): Element | null {
    for (const el of root.querySelectorAll(STEP_SELECTOR)) {
        if (el.getAttribute('data-row') === cursor.row && el.getAttribute('data-step') === String(cursor.step)) return el;
    }
    return null;
}

/**
 * Sends this tab's cursor to `channel` and outlines the peers' cursors under
 * `root` (the document). Returns the function that stops both and clears the marks.
 */
export function bindPeerCursors(channel: PresenceChannel, root: Document = document): () => void {
    let marked: Element[] = [];
    let local: CollabCursor | null = null;

    const setLocal = (cursor: CollabCursor | null) => {
        if (cursor === local || (cursor && local && cursor.row === local.row && cursor.step === local.step)) return;
        local = cursor;
        channel.setPresence({ cursor });
    };

    const clearMarks = () => {
        for (const el of marked) {
            el.removeAttribute(PEER_CURSOR_ATTR);
            (el as HTMLElement | SVGElement).style?.removeProperty('--peer-color');
        }
        marked = [];
    };

    const render = () => {
        clearMarks();
        for (const [clientId, presence] of channel.presence()) {
            if (!presence.cursor) continue;
            const el = stepElement(root, presence.cursor);
            if (!el) continue;
            el.setAttribute(PEER_CURSOR_ATTR, String(clientId));
            (el as HTMLElement | SVGElement).style?.setProperty('--peer-color', peerColor(clientId));
            marked.push(el);
        }
    };

    const onPointerOver = (e: Event) => setLocal(cursorAt(e.target));
    const onPointerOut = (e: Event) => {
        // Left the window.
        if ((e as PointerEvent).relatedTarget === null) setLocal(null);
    };
    const onFocusIn = (e: Event) => setLocal(cursorAt(e.target));

    root.addEventListener('pointerover', onPointerOver, true);
    root.addEventListener('pointerout', onPointerOut, true);
    root.addEventListener('focusin', onFocusIn, true);
    const unsubscribe = channel.subscribe(render);
    render();

    return () => {
        root.removeEventListener('pointerover', onPointerOver, true);
        root.removeEventListener('pointerout', onPointerOut, true);
        root.removeEventListener('focusin', onFocusIn, true);
        unsubscribe();
        clearMarks();
        channel.setPresence(null);
    };
}
