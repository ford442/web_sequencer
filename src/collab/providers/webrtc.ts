/**
 * The `webrtc` collab provider (#1597 P3): syncs a doc with the docs of other
 * people, browser to browser. Threat model, protocol and limits:
 * docs/collab.md; why it is written here: docs/adr/0002-collab-transport.md.
 *
 * Loaded on demand, when somebody shares a song or joins a room. The pieces
 * (`webrtc/`): `roomKeys` turns the link's secret into keys, `signalling` and
 * `rtcConnector` open a channel to each person in the room, `peerLink` runs
 * the handshake and the limits on one, `updateGuard` tries each edit on a copy
 * of the document first. This file is what a `CollabProvider` does with them.
 *
 * Every peer is linked to every other, so an edit goes from its author to each
 * of them directly. Where two cannot connect, the regular sync requests bring
 * them each other's edits through a third.
 */

import * as Y from 'yjs';
import { copyPresence, parsePresence, samePresence } from './presenceCodec';
import type { CollabPresence, CollabProvider, CollabProviderStatus } from './types';
import { utf8, type Bytes } from './webrtc/bytes';
import { LIMITS, PeerViolation, TokenBucket, senderRate, type ViolationReason } from './webrtc/limits';
import { PeerLink, type ChannelBinding, type LinkPeer, type PeerChannel } from './webrtc/peerLink';
import type { ConnectorHandlers, ConnectorStatus, RoomConnector } from './webrtc/rtcConnector';
import type { RoomKeys, RoomRole } from './webrtc/roomKeys';
import { UpdateGuard } from './webrtc/updateGuard';
import { MESSAGE, type MessageType } from './webrtc/wire';

/** Edits made within this long go out as one update. */
const UPDATE_BATCH_MS = 25;
const PRESENCE_INTERVAL_MS = 50;
const SYNC_INTERVAL_MS = 10_000;
const MAX_KEPT_DROPS = 5;

export interface RoomPeer {
    clientId: number;
    role: RoomRole;
    name: string | null;
}

export interface DroppedPeer {
    reason: ViolationReason;
    name: string | null;
    at: number;
}

/** What the room looks like from here, for the panel. A new object on every change. */
export interface RoomSnapshot {
    signalling: ConnectorStatus;
    peers: readonly RoomPeer[];
    /** People we are still connecting to. */
    connecting: number;
    /** People in the room this network could not reach. */
    unreachable: number;
    /** The last peers dropped for breaking the protocol's rules, newest first. */
    drops: readonly DroppedPeer[];
    /** This document no longer fits a message, so new people cannot get it. */
    tooLarge: boolean;
}

export interface WebrtcProvider extends CollabProvider {
    readonly kind: 'webrtc';
    readonly role: RoomRole;
    getSnapshot(): RoomSnapshot;
    /** This page's room clock, in milliseconds. */
    now(): number;
    /** What to add to `now()` to get that peer's clock, or null when not known (yet). */
    clockOffset(clientId: number): number | null;
}

export interface WebrtcProviderOptions {
    keys: RoomKeys;
    /** Opens the channels: `createRtcConnector` in the app, an in-memory hub in tests. */
    connect: (handlers: ConnectorHandlers) => RoomConnector;
    now?: () => number;
}

interface LiveLink {
    /** The connector's name for the peer. */
    key: string;
    link: PeerLink;
    peer: LinkPeer;
    presence: CollabPresence | null;
    mergeTime: TokenBucket;
    /** A sync request of ours it has not answered yet. */
    asked: boolean;
    /** Runs when the next request may go out, if one is due. */
    askAgain: ReturnType<typeof setTimeout> | null;
    askBucket: TokenBucket;
}

const EMPTY_UPDATE = Y.encodeStateAsUpdate(new Y.Doc());

class WebrtcRoom implements WebrtcProvider {
    readonly kind = 'webrtc' as const;
    readonly room: string;
    readonly role: RoomRole;
    readonly now: () => number;
    status: CollabProviderStatus = 'connected';
    synced = false;

    private readonly doc: Y.Doc;
    private readonly keys: RoomKeys;
    private readonly guard: UpdateGuard;
    private readonly connector: RoomConnector;
    private readonly live = new Map<number, LiveLink>();
    private readonly shaking = new Set<PeerLink>();
    private readonly blockedClients = new Set<number>();
    private readonly listeners = new Set<() => void>();
    private readonly syncWaiters = new Set<(synced: boolean) => void>();
    private readonly syncTimer: ReturnType<typeof setInterval>;
    private snapshot: RoomSnapshot = {
        signalling: 'connecting', peers: [], connecting: 0, unreachable: 0, drops: [], tooLarge: false,
    };
    private localPresence: CollabPresence | null = null;
    private presenceTimer: ReturnType<typeof setTimeout> | null = null;
    private batch: Uint8Array[] = [];
    private batchTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(doc: Y.Doc, options: WebrtcProviderOptions) {
        this.doc = doc;
        this.keys = options.keys;
        this.role = options.keys.role;
        this.room = options.keys.roomId;
        this.now = options.now ?? (() => performance.now());
        this.guard = new UpdateGuard(doc);
        doc.on('update', this.onDocUpdate);
        this.syncTimer = setInterval(() => this.live.forEach((peer) => this.askForState(peer)), SYNC_INTERVAL_MS);
        this.connector = options.connect({
            onStatus: (signalling) => this.update({ signalling }),
            onReach: (connecting, unreachable) => {
                if (connecting !== this.snapshot.connecting || unreachable !== this.snapshot.unreachable) {
                    this.update({ connecting, unreachable });
                }
            },
            onChannel: (key, channel, binding) => this.onChannel(key, channel, binding),
            isLinked: (clientId) => this.live.has(clientId),
        });
    }

    // ---- CollabProvider ----

    peers(): number[] {
        return [...this.live.keys()];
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

    setPresence(presence: CollabPresence | null): void {
        const next = copyPresence(presence);
        if (samePresence(this.localPresence, next)) return;
        this.localPresence = next;
        this.presenceTimer ??= setTimeout(() => {
            this.presenceTimer = null;
            this.live.forEach((peer) => this.sendPresence(peer));
        }, PRESENCE_INTERVAL_MS);
    }

    presence(): ReadonlyMap<number, CollabPresence> {
        const out = new Map<number, CollabPresence>();
        for (const [clientId, { presence }] of this.live) if (presence) out.set(clientId, presence);
        return out;
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    destroy(): void {
        if (this.status === 'disconnected') return;
        this.flushBatch();
        this.status = 'disconnected';
        clearInterval(this.syncTimer);
        if (this.presenceTimer !== null) clearTimeout(this.presenceTimer);
        this.doc.off('update', this.onDocUpdate);
        this.guard.destroy();
        for (const { link } of [...this.live.values()]) link.close();
        for (const link of [...this.shaking]) link.close();
        this.connector.close();
        this.live.clear();
        for (const finish of [...this.syncWaiters]) finish(this.synced);
        this.update({ peers: [], connecting: 0, unreachable: 0 });
    }

    // ---- the room ----

    getSnapshot(): RoomSnapshot {
        return this.snapshot;
    }

    clockOffset(clientId: number): number | null {
        return this.live.get(clientId)?.link.clockOffset() ?? null;
    }

    private update(change: Partial<RoomSnapshot>): void {
        this.snapshot = { ...this.snapshot, ...change };
        for (const listener of [...this.listeners]) listener();
    }

    private updatePeers(change: Partial<RoomSnapshot> = {}): void {
        const peers = [...this.live.values()].map(({ peer, presence }) => ({ ...peer, name: presence?.name ?? null }));
        this.update({ ...change, peers });
    }

    // ---- links ----

    private onChannel(key: string, channel: PeerChannel, binding: ChannelBinding): void {
        if (this.status === 'disconnected' || this.live.size + this.shaking.size >= LIMITS.roomSize - 1) {
            channel.close();
            return;
        }
        let live: LiveLink | null = null;
        const link = new PeerLink({
            channel,
            binding,
            keys: this.keys,
            clientId: this.doc.clientID,
            now: this.now,
            handlers: {
                onReady: (peer) => {
                    this.shaking.delete(link);
                    if (this.live.has(peer.clientId) || this.blockedClients.has(peer.clientId)) return false;
                    live = {
                        key, link, peer, presence: null, asked: false,
                        askAgain: null,
                        askBucket: new TokenBucket(senderRate(LIMITS.syncRequests), this.now),
                        mergeTime: new TokenBucket(LIMITS.mergeTime, this.now),
                    };
                    this.live.set(peer.clientId, live);
                    this.askForState(live);
                    if (this.localPresence) this.sendPresence(live);
                    this.updatePeers();
                    return true;
                },
                onMessage: (type, payload) => {
                    if (live) this.onMessage(live, type, payload);
                },
                onClosed: (violation) => {
                    this.shaking.delete(link);
                    this.onClosed(key, live, violation);
                },
            },
        });
        this.shaking.add(link);
    }

    private onClosed(key: string, live: LiveLink | null, violation: ViolationReason | null): void {
        if (live?.askAgain) clearTimeout(live.askAgain);
        if (live && this.live.get(live.peer.clientId) === live) this.live.delete(live.peer.clientId);
        if (this.status === 'disconnected') return;
        if (!violation) {
            this.updatePeers();
            return;
        }
        // A peer that is only slow, on its side or on the network, may try again.
        if (violation !== 'handshake-timeout' && violation !== 'too-slow') {
            if (live) this.blockedClients.add(live.peer.clientId);
            this.connector.block(key);
        }
        const drop: DroppedPeer = { reason: violation, name: live?.presence?.name ?? null, at: Date.now() };
        this.updatePeers({ drops: [drop, ...this.snapshot.drops].slice(0, MAX_KEPT_DROPS) });
    }

    private onMessage(from: LiveLink, type: MessageType, payload: Bytes): void {
        switch (type) {
            case MESSAGE.syncRequest:
                this.answer(from, payload);
                return;
            case MESSAGE.state:
                if (from.peer.role !== 'editor') throw new PeerViolation('read-only');
                if (!from.asked) throw new PeerViolation('malformed', 'a state nobody asked for');
                from.asked = false;
                if (this.guard.admit(payload, this, from.mergeTime)) this.markSynced();
                return;
            case MESSAGE.update:
                if (from.peer.role !== 'editor') throw new PeerViolation('read-only');
                // It builds on somebody else's edit that is not here yet. Its sender has both.
                if (!this.guard.admit(payload, this, from.mergeTime)) this.askForState(from);
                return;
            case MESSAGE.presence:
                this.onPresence(from, payload);
                return;
            default:
                throw new PeerViolation('malformed', `message type ${type}`);
        }
    }

    // ---- the document ----

    private readonly onDocUpdate = (update: Uint8Array, origin: unknown): void => {
        // A viewer's edits would only get it dropped (the app makes none).
        if (origin === this || this.role !== 'editor') return;
        this.batch.push(update);
        this.batchTimer ??= setTimeout(() => this.flushBatch(), UPDATE_BATCH_MS);
    };

    private flushBatch(): void {
        if (this.batchTimer !== null) clearTimeout(this.batchTimer);
        this.batchTimer = null;
        const batch = this.batch;
        this.batch = [];
        if (batch.length === 0 || this.live.size === 0) return;
        const update = batch.length === 1 ? batch[0] : Y.mergeUpdates(batch);
        if (!this.fits(update)) return;
        for (const { link } of this.live.values()) link.send(MESSAGE.update, update);
    }

    private askForState(from: LiveLink): void {
        // Viewers have nothing to give, and one request is enough at a time:
        // the answer has everything the peer sent before it.
        if (from.peer.role !== 'editor' || from.asked || from.askAgain) return;
        const wait = from.askBucket.waitMs();
        if (wait > 0) {
            from.askAgain = setTimeout(() => {
                from.askAgain = null;
                this.askForState(from);
            }, wait);
            return;
        }
        from.askBucket.take();
        from.asked = true;
        from.link.send(MESSAGE.syncRequest, () => Y.encodeStateVector(this.doc));
    }

    private answer(to: LiveLink, stateVector: Bytes): void {
        // A viewer's copy of the song is not taken by anyone.
        if (this.role !== 'editor') return;
        // What is still waiting to go out is in the answer too.
        this.flushBatch();
        let update: Uint8Array;
        try {
            update = Y.encodeStateAsUpdate(this.doc, stateVector);
        } catch (err) {
            throw new PeerViolation('malformed', err instanceof Error ? err.message : 'state vector');
        }
        to.link.send(MESSAGE.state, this.fits(update) ? update : EMPTY_UPDATE);
    }

    private fits(update: Uint8Array): boolean {
        const tooLarge = update.byteLength > LIMITS.messageBytes;
        if (tooLarge !== this.snapshot.tooLarge && (tooLarge || update.byteLength > LIMITS.messageBytes / 2)) {
            if (tooLarge) console.warn(`[collab] ${update.byteLength} bytes are too many to send to the room`);
            this.update({ tooLarge });
        }
        return !tooLarge;
    }

    private markSynced(): void {
        if (this.synced) return;
        this.synced = true;
        for (const finish of [...this.syncWaiters]) finish(true);
        this.update({});
    }

    // ---- presence ----

    private sendPresence(to: LiveLink): void {
        to.link.send(MESSAGE.presence, this.localPresence ? utf8(JSON.stringify(this.localPresence)) : new Uint8Array(0));
    }

    private onPresence(from: LiveLink, payload: Bytes): void {
        let value: unknown = null;
        if (payload.byteLength > 0) {
            try {
                value = JSON.parse(new TextDecoder().decode(payload));
            } catch {
                throw new PeerViolation('malformed', 'presence is not JSON');
            }
        }
        const presence = parsePresence(value);
        if (presence === undefined) throw new PeerViolation('malformed', 'presence');
        if (samePresence(from.presence, presence)) return;
        const renamed = from.presence?.name !== presence?.name;
        from.presence = presence;
        if (renamed) this.updatePeers();
        else this.update({});
    }
}

/** Join the room of `options.keys` with `doc`. */
export function createWebrtcProvider(doc: Y.Doc, options: WebrtcProviderOptions): WebrtcProvider {
    return new WebrtcRoom(doc, options);
}
