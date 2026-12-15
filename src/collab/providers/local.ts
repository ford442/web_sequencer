/**
 * The `local` collab provider (#1597 P1): syncs a doc with every other doc in
 * the same BroadcastChannel room — other tabs and windows of this origin on
 * this device. No server, no network; also the provider tests run on.
 *
 * Protocol (structured-clone messages, `v` = PROTOCOL_VERSION):
 *
 *   hello  { from, sv }            joining: "here is my state vector"
 *   state  { from, to, update, sv } reply to a hello: what `to` is missing, plus
 *                                  my state vector so `to` can send back what I
 *                                  am missing (a reply to a reply has `sv: null`)
 *   update { from, update }        an edit made here, as it happens
 *   bye    { from }                leaving
 *   presence { from, state }       what this tab shows the others (null: nothing);
 *                                  re-sent to each new peer and every
 *                                  PRESENCE_REFRESH_MS, dropped after
 *                                  PRESENCE_TIMEOUT_MS of silence (a tab that
 *                                  closed without a bye). A build that does not
 *                                  know it ignores it, so `v` stays 1.
 *
 * `from`/`to` are doc client ids. A channel never hears its own messages.
 */

import * as Y from 'yjs';
import type { CollabCursor, CollabPresence, CollabProvider, CollabProviderStatus } from './types';

export const PROTOCOL_VERSION = 1;
const CHANNEL_PREFIX = 'hyphon-collab:';
export const PRESENCE_REFRESH_MS = 10_000;
export const PRESENCE_TIMEOUT_MS = 30_000;
/** Longest row key a presence message may carry. */
const MAX_ROW_LENGTH = 64;
/** Highest step index a presence message may carry. */
const MAX_STEP = 4095;

type LocalMessage =
    | { v: typeof PROTOCOL_VERSION; t: 'hello'; from: number; sv: Uint8Array }
    | { v: typeof PROTOCOL_VERSION; t: 'state'; from: number; to: number; update: Uint8Array; sv: Uint8Array | null }
    | { v: typeof PROTOCOL_VERSION; t: 'update'; from: number; update: Uint8Array }
    | { v: typeof PROTOCOL_VERSION; t: 'bye'; from: number }
    | { v: typeof PROTOCOL_VERSION; t: 'presence'; from: number; state: CollabPresence | null };

/** The part of `BroadcastChannel` the provider uses (tests pass a fake). */
export interface LocalChannel {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
    removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
    close(): void;
}

export interface LocalProviderOptions {
    room: string;
    /** Defaults to `new BroadcastChannel(name)`. */
    createChannel?: (name: string) => LocalChannel;
    /** Presence timing (tests shorten them). */
    presenceRefreshMs?: number;
    presenceTimeoutMs?: number;
}

function isBytes(value: unknown): value is Uint8Array {
    return value instanceof Uint8Array;
}

function isId(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value);
}

function parseCursor(value: unknown): CollabCursor | null | undefined {
    if (value === null) return null;
    if (typeof value !== 'object') return undefined;
    const c = value as Record<string, unknown>;
    if (typeof c.row !== 'string' || c.row.length === 0 || c.row.length > MAX_ROW_LENGTH) return undefined;
    if (!isId(c.step) || c.step < 0 || c.step > MAX_STEP) return undefined;
    return { row: c.row, step: c.step };
}

/** A peer's presence, copied field by field (unknown fields are dropped), or undefined if malformed. */
function parsePresence(value: unknown): CollabPresence | null | undefined {
    if (value === null) return null;
    if (typeof value !== 'object') return undefined;
    const cursor = parseCursor((value as Record<string, unknown>).cursor ?? null);
    return cursor === undefined ? undefined : { cursor };
}

/** The message, or null for anything this version does not speak. */
function parseMessage(data: unknown): LocalMessage | null {
    if (data === null || typeof data !== 'object') return null;
    const m = data as Record<string, unknown>;
    if (m.v !== PROTOCOL_VERSION || !isId(m.from)) return null;
    switch (m.t) {
        case 'hello':
            return isBytes(m.sv) ? (m as LocalMessage) : null;
        case 'state':
            return isId(m.to) && isBytes(m.update) && (m.sv === null || isBytes(m.sv)) ? (m as LocalMessage) : null;
        case 'update':
            return isBytes(m.update) ? (m as LocalMessage) : null;
        case 'bye':
            return m as LocalMessage;
        case 'presence': {
            const state = parsePresence(m.state);
            return state === undefined ? null : { v: PROTOCOL_VERSION, t: 'presence', from: m.from, state };
        }
        default:
            return null;
    }
}

function samePresence(a: CollabPresence | null, b: CollabPresence | null): boolean {
    if (a === null || b === null) return a === b;
    if (a.cursor === null || b.cursor === null) return a.cursor === b.cursor;
    return a.cursor.row === b.cursor.row && a.cursor.step === b.cursor.step;
}

/** An update that carries no structs and no deletions. */
function isEmptyUpdate(update: Uint8Array): boolean {
    return update.byteLength <= 2 && update.every((byte) => byte === 0);
}

class LocalProvider implements CollabProvider {
    readonly kind = 'local' as const;
    readonly room: string;
    status: CollabProviderStatus = 'connected';
    synced = false;

    private readonly doc: Y.Doc;
    private readonly channel: LocalChannel;
    private readonly peerIds = new Set<number>();
    private readonly listeners = new Set<() => void>();
    private readonly syncWaiters = new Set<(synced: boolean) => void>();
    private readonly peerPresence = new Map<number, { state: CollabPresence; seen: number }>();
    private localPresence: CollabPresence | null = null;
    private lastPresencePost = 0;
    private readonly presenceRefreshMs: number;
    private readonly presenceTimeoutMs: number;
    private readonly presenceTimer: ReturnType<typeof setInterval>;

    constructor(doc: Y.Doc, options: LocalProviderOptions) {
        this.doc = doc;
        this.room = options.room;
        const create = options.createChannel ?? ((name: string) => new BroadcastChannel(name) as LocalChannel);
        this.channel = create(CHANNEL_PREFIX + options.room);
        this.channel.addEventListener('message', this.onMessage);
        doc.on('update', this.onDocUpdate);
        this.presenceRefreshMs = options.presenceRefreshMs ?? PRESENCE_REFRESH_MS;
        this.presenceTimeoutMs = options.presenceTimeoutMs ?? PRESENCE_TIMEOUT_MS;
        this.presenceTimer = setInterval(this.onPresenceTick, Math.min(this.presenceRefreshMs, this.presenceTimeoutMs / 2));
        this.post({ v: PROTOCOL_VERSION, t: 'hello', from: doc.clientID, sv: Y.encodeStateVector(doc) });
    }

    setPresence(presence: CollabPresence | null): void {
        const next = presence ? { cursor: presence.cursor ? { row: presence.cursor.row, step: presence.cursor.step } : null } : null;
        if (samePresence(this.localPresence, next)) return;
        this.localPresence = next;
        this.lastPresencePost = Date.now();
        this.post({ v: PROTOCOL_VERSION, t: 'presence', from: this.doc.clientID, state: next });
    }

    presence(): ReadonlyMap<number, CollabPresence> {
        return new Map([...this.peerPresence].map(([id, entry]) => [id, entry.state]));
    }

    private readonly onPresenceTick = (): void => {
        const now = Date.now();
        if (this.localPresence && now - this.lastPresencePost >= this.presenceRefreshMs) {
            this.lastPresencePost = now;
            this.post({ v: PROTOCOL_VERSION, t: 'presence', from: this.doc.clientID, state: this.localPresence });
        }
        let dropped = false;
        for (const [id, entry] of this.peerPresence) {
            if (now - entry.seen > this.presenceTimeoutMs) {
                this.peerPresence.delete(id);
                dropped = true;
            }
        }
        if (dropped) this.emit();
    };

    peers(): number[] {
        return [...this.peerIds];
    }

    whenSynced(timeoutMs: number): Promise<boolean> {
        if (this.synced) return Promise.resolve(true);
        if (this.status === 'disconnected') return Promise.resolve(false);
        return new Promise((resolve) => {
            const finish = (synced: boolean) => {
                clearTimeout(timer);
                this.syncWaiters.delete(finish);
                resolve(synced);
            };
            const timer = setTimeout(() => finish(false), timeoutMs);
            this.syncWaiters.add(finish);
        });
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    destroy(): void {
        if (this.status === 'disconnected') return;
        this.post({ v: PROTOCOL_VERSION, t: 'bye', from: this.doc.clientID });
        clearInterval(this.presenceTimer);
        this.doc.off('update', this.onDocUpdate);
        this.channel.removeEventListener('message', this.onMessage);
        this.channel.close();
        this.status = 'disconnected';
        this.peerIds.clear();
        this.peerPresence.clear();
        for (const finish of [...this.syncWaiters]) finish(this.synced);
        this.emit();
    }

    private post(message: LocalMessage): void {
        if (this.status === 'connected') this.channel.postMessage(message);
    }

    private emit(): void {
        for (const listener of [...this.listeners]) listener();
    }

    private seePeer(id: number): void {
        if (this.peerIds.has(id)) return;
        this.peerIds.add(id);
        // A new peer has not seen what this tab shows.
        if (this.localPresence) this.post({ v: PROTOCOL_VERSION, t: 'presence', from: this.doc.clientID, state: this.localPresence });
        this.emit();
    }

    private markSynced(): void {
        if (this.synced) return;
        this.synced = true;
        for (const finish of [...this.syncWaiters]) finish(true);
        this.emit();
    }

    private apply(update: Uint8Array): void {
        try {
            Y.applyUpdate(this.doc, update, this);
        } catch (err) {
            // A peer on an incompatible build; its edits cannot be merged here.
            console.warn('[collab] dropped an update this doc cannot apply', err);
        }
    }

    private readonly onDocUpdate = (update: Uint8Array, origin: unknown): void => {
        if (origin === this) return;
        this.post({ v: PROTOCOL_VERSION, t: 'update', from: this.doc.clientID, update });
    };

    private readonly onMessage = (event: { data: unknown }): void => {
        const message = parseMessage(event.data);
        const self = this.doc.clientID;
        if (!message || message.from === self || this.status === 'disconnected') return;
        switch (message.t) {
            case 'hello':
                this.seePeer(message.from);
                this.post({
                    v: PROTOCOL_VERSION,
                    t: 'state',
                    from: self,
                    to: message.from,
                    update: Y.encodeStateAsUpdate(this.doc, message.sv),
                    sv: Y.encodeStateVector(this.doc),
                });
                break;
            case 'state': {
                if (message.to !== self) break;
                this.seePeer(message.from);
                this.apply(message.update);
                if (message.sv) {
                    const missing = Y.encodeStateAsUpdate(this.doc, message.sv);
                    if (!isEmptyUpdate(missing)) {
                        this.post({ v: PROTOCOL_VERSION, t: 'state', from: self, to: message.from, update: missing, sv: null });
                    }
                }
                this.markSynced();
                break;
            }
            case 'update':
                this.seePeer(message.from);
                this.apply(message.update);
                break;
            case 'bye': {
                const hadPresence = this.peerPresence.delete(message.from);
                if (this.peerIds.delete(message.from) || hadPresence) this.emit();
                break;
            }
            case 'presence': {
                this.seePeer(message.from);
                const before = this.peerPresence.get(message.from)?.state ?? null;
                if (message.state) this.peerPresence.set(message.from, { state: message.state, seen: Date.now() });
                else this.peerPresence.delete(message.from);
                if (!samePresence(before, message.state)) this.emit();
                break;
            }
        }
    };
}

/** Join `options.room` with `doc` over BroadcastChannel. */
export function createLocalProvider(doc: Y.Doc, options: LocalProviderOptions): CollabProvider {
    return new LocalProvider(doc, options);
}
