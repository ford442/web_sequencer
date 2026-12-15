import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { PROTOCOL_VERSION, createLocalProvider, type LocalProviderOptions } from '../providers/local';
import type { CollabProvider } from '../providers/types';
import { bindPeerCursors, cursorAt, PEER_CURSOR_ATTR, peerColor } from '../peerCursors';
import { createChannelHub, type ChannelHub } from './channelHub';

const ROOM = 'project:presence';
const CHANNEL = `hyphon-collab:${ROOM}`;

let providers: CollabProvider[] = [];
let cleanups: (() => void)[] = [];

afterEach(() => {
    for (const c of cleanups) c();
    cleanups = [];
    for (const provider of providers) provider.destroy();
    providers = [];
    document.body.innerHTML = '';
});

function join(hub: ChannelHub, options: Partial<LocalProviderOptions> = {}) {
    const doc = new Y.Doc();
    const provider = createLocalProvider(doc, { room: ROOM, createChannel: hub.createChannel, ...options });
    providers.push(provider);
    return { doc, provider };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('local provider presence', () => {
    it('shows each peer the others\' cursors, and nothing of its own', async () => {
        const hub = createChannelHub();
        const a = join(hub);
        const b = join(hub);
        await hub.settle();
        a.provider.setPresence({ cursor: { row: 'kick', step: 3 } });
        await hub.settle();
        expect(b.provider.presence().get(a.doc.clientID)).toEqual({ cursor: { row: 'kick', step: 3 } });
        expect(a.provider.presence().size).toBe(0);
    });

    it('a tab that joins later is told what the others show', async () => {
        const hub = createChannelHub();
        const a = join(hub);
        a.provider.setPresence({ cursor: { row: 'bass303', step: 7 } });
        await hub.settle();
        const late = join(hub);
        await hub.settle();
        expect(late.provider.presence().get(a.doc.clientID)?.cursor).toEqual({ row: 'bass303', step: 7 });
    });

    it('notifies on a change only, and forgets a peer that leaves or clears it', async () => {
        const hub = createChannelHub();
        const a = join(hub);
        const b = join(hub);
        await hub.settle();
        const listener = vi.fn();
        b.provider.subscribe(listener);
        a.provider.setPresence({ cursor: { row: 'kick', step: 1 } });
        a.provider.setPresence({ cursor: { row: 'kick', step: 1 } });
        await hub.settle();
        expect(listener).toHaveBeenCalledTimes(1);
        a.provider.setPresence(null);
        await hub.settle();
        expect(b.provider.presence().size).toBe(0);
        a.provider.setPresence({ cursor: { row: 'kick', step: 2 } });
        await hub.settle();
        a.provider.destroy();
        await hub.settle();
        expect(b.provider.presence().size).toBe(0);
    });

    it('re-sends while set, and drops a peer that went silent (closed without a bye)', async () => {
        const hub = createChannelHub();
        const a = join(hub, { presenceRefreshMs: 20, presenceTimeoutMs: 1000 });
        const b = join(hub, { presenceRefreshMs: 20, presenceTimeoutMs: 60 });
        await hub.settle();
        a.provider.setPresence({ cursor: { row: 'kick', step: 0 } });
        await sleep(150);
        // Still there: a's refreshes keep it alive past b's 60 ms timeout.
        expect(b.provider.presence().has(a.doc.clientID)).toBe(true);
        // Silence a without a bye.
        (a.provider as unknown as { status: string }).status = 'disconnected';
        await sleep(150);
        expect(b.provider.presence().has(a.doc.clientID)).toBe(false);
    });

    it('ignores malformed presence and copies only the known fields', async () => {
        const hub = createChannelHub();
        const b = join(hub);
        await hub.settle();
        hub.inject(CHANNEL, { v: PROTOCOL_VERSION, t: 'presence', from: 11, state: { cursor: { row: '', step: 1 } } });
        hub.inject(CHANNEL, { v: PROTOCOL_VERSION, t: 'presence', from: 12, state: { cursor: { row: 'kick', step: -1 } } });
        hub.inject(CHANNEL, { v: PROTOCOL_VERSION, t: 'presence', from: 13, state: { cursor: { row: 'x'.repeat(65), step: 1 } } });
        hub.inject(CHANNEL, { v: PROTOCOL_VERSION, t: 'presence', from: 14, state: 'here' });
        hub.inject(CHANNEL, { v: PROTOCOL_VERSION, t: 'presence', from: 15, state: { cursor: { row: 'kick', step: 2, html: '<b>' }, extra: 1 } });
        await hub.settle();
        expect([...b.provider.presence().keys()]).toEqual([15]);
        expect(b.provider.presence().get(15)).toEqual({ cursor: { row: 'kick', step: 2 } });
    });
});

function grid(): SVGGElement[] {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const steps: SVGGElement[] = [];
    for (const [row, step] of [['kick', 0], ['kick', 1], ['bass303', 0]] as const) {
        const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        g.setAttribute('class', 'svg-step');
        g.setAttribute('data-row', row);
        g.setAttribute('data-step', String(step));
        g.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'rect'));
        svg.appendChild(g);
        steps.push(g);
    }
    document.body.appendChild(svg);
    return steps;
}

describe('peer cursors on the grid', () => {
    it('reads the cell under an element', () => {
        const [kick0] = grid();
        expect(cursorAt(kick0.firstChild)).toEqual({ row: 'kick', step: 0 });
        expect(cursorAt(document.body)).toBeNull();
        expect(cursorAt(null)).toBeNull();
    });

    it('sends the hovered or focused step, once per change, and clears it on unbind', () => {
        const [, kick1, bass0] = grid();
        const setPresence = vi.fn();
        const unbind = bindPeerCursors({ setPresence, presence: () => new Map(), subscribe: () => () => {} });
        kick1.firstChild!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        kick1.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        bass0.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        document.body.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        unbind();
        expect(setPresence.mock.calls).toEqual([
            [{ cursor: { row: 'kick', step: 1 } }],
            [{ cursor: { row: 'bass303', step: 0 } }],
            [{ cursor: null }],
            [null],
        ]);
    });

    it('outlines each peer\'s step in its colour, follows moves and clears on unbind', () => {
        const [kick0, kick1, bass0] = grid();
        let presence = new Map([[5, { cursor: { row: 'kick', step: 1 } }], [6, { cursor: null }]]);
        let notify = () => {};
        const unbind = bindPeerCursors({
            setPresence: () => {},
            presence: () => presence,
            subscribe: (l) => { notify = l; return () => {}; },
        });
        expect(kick1.getAttribute(PEER_CURSOR_ATTR)).toBe('5');
        expect(kick1.style.getPropertyValue('--peer-color')).toBe(peerColor(5));
        expect(kick0.hasAttribute(PEER_CURSOR_ATTR)).toBe(false);

        presence = new Map([[5, { cursor: { row: 'bass303', step: 0 } }]]);
        notify();
        expect(kick1.hasAttribute(PEER_CURSOR_ATTR)).toBe(false);
        expect(bass0.getAttribute(PEER_CURSOR_ATTR)).toBe('5');

        unbind();
        expect(bass0.hasAttribute(PEER_CURSOR_ATTR)).toBe(false);
    });

    it('two tabs end to end: a hover in one outlines the step in the other', async () => {
        const hub = createChannelHub();
        const a = join(hub);
        const b = join(hub);
        await hub.settle();
        const [, kick1] = grid();
        // Both tabs share this one document in the test; a only sends, b only draws.
        cleanups.push(bindPeerCursors({ setPresence: (p) => a.provider.setPresence(p), presence: () => new Map(), subscribe: () => () => {} }));
        cleanups.push(bindPeerCursors({ setPresence: () => {}, presence: () => b.provider.presence(), subscribe: (l) => b.provider.subscribe(l) }));
        kick1.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        await hub.settle();
        expect(kick1.getAttribute(PEER_CURSOR_ATTR)).toBe(String(a.doc.clientID));
    });
});
