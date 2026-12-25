/**
 * Opens a data channel to every other browser in the room: the signalling
 * relay says who is there, and whoever joined last calls the others.
 *
 * What happens on a channel is `PeerLink`'s business. This file only makes
 * channels, replaces broken ones, and keeps the number of them bounded.
 */

import type { Bytes } from './bytes';
import { LIMITS, TokenBucket } from './limits';
import type { ChannelBinding, LinkSide, PeerChannel } from './peerLink';
import { Signalling, type SignalNote, type SignalSocket, type SignallingStatus } from './signalling';
import type { RoomKeys } from './roomKeys';

export type ConnectorStatus = SignallingStatus;

export interface ConnectorHandlers {
    onStatus(status: ConnectorStatus): void;
    /** A channel to `peer` is open. */
    onChannel(peer: string, channel: PeerChannel, binding: ChannelBinding): void;
    /** True when there is a working connection to that doc client id already. */
    isLinked(clientId: number): boolean;
    /** How many peers we are trying to reach, and how many could not be reached. */
    onReach(connecting: number, unreachable: number): void;
}

/** Makes channels. `RtcConnector` in the app; an in-memory one in tests. */
export interface RoomConnector {
    /** Never talk to this peer again. */
    block(peer: string): void;
    close(): void;
}

export interface RtcConnectorOptions {
    signalUrl: string;
    iceServers: RTCIceServer[];
    /** From `makeCertificates`. */
    certificates?: RTCCertificate[];
    keys: RoomKeys;
    clientId: number;
    handlers: ConnectorHandlers;
    createSocket?: (url: string) => SignalSocket;
}

const CHANNEL_LABEL = 'hyphon';
const ATTEMPT_TIMEOUT_MS = 20_000;
/** An answer takes one round trip through the relay. */
const ANSWER_TIMEOUT_MS = 8000;
const MAX_ATTEMPTS = 4;
const RETRY_MS = 2000;
const LOW_BUFFER_BYTES = 256 * 1024;
const MAX_EARLY_FRAMES = 16;
const MAX_ICE_QUEUE = 64;

/**
 * The DTLS certificate for this stay in the room, to have before the first
 * call. Left to itself, Chromium makes one per connection in the background,
 * and now and then fails to answer because it is not there yet ("Fingerprint
 * provided but no identity available").
 */
export async function makeCertificates(): Promise<RTCCertificate[]> {
    try {
        const algorithm: EcKeyGenParams = { name: 'ECDSA', namedCurve: 'P-256' };
        return [await RTCPeerConnection.generateCertificate(algorithm)];
    } catch (err) {
        console.warn('[collab] could not make a certificate; the browser makes its own', err);
        return [];
    }
}

/** The certificate fingerprints an SDP announces, in one canonical string. */
export function sdpFingerprints(sdp: string): string {
    const found = [...sdp.matchAll(/^a=fingerprint:(\S+) ([0-9A-Fa-f:]+)\s*$/gm)];
    return [...new Set(found.map(([, hash, hex]) => `${hash.toLowerCase()} ${hex.toUpperCase()}`))].sort().join(',');
}

function wrapChannel(raw: RTCDataChannel): PeerChannel {
    raw.binaryType = 'arraybuffer';
    raw.bufferedAmountLowThreshold = LOW_BUFFER_BYTES;
    let onMessage: PeerChannel['onMessage'] = null;
    /** What arrives between the channel opening and the link listening. */
    let early: Uint8Array[] = [];
    const channel: PeerChannel = {
        send: (data: Bytes) => raw.send(data),
        get bufferedAmount() {
            return raw.bufferedAmount;
        },
        drained: () => new Promise((resolve) => {
            if (raw.readyState !== 'open' || raw.bufferedAmount <= LOW_BUFFER_BYTES) return resolve();
            const done = () => {
                raw.removeEventListener('bufferedamountlow', done);
                raw.removeEventListener('close', done);
                resolve();
            };
            raw.addEventListener('bufferedamountlow', done);
            raw.addEventListener('close', done);
        }),
        close: () => raw.close(),
        get onMessage() {
            return onMessage;
        },
        set onMessage(listener) {
            onMessage = listener;
            const waiting = early;
            early = [];
            if (listener) waiting.forEach(listener);
        },
        onClose: null,
    };
    raw.addEventListener('message', (event: MessageEvent<unknown>) => {
        // Text is never ours: an empty frame makes the link drop the peer.
        const data = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : new Uint8Array(0);
        if (onMessage) onMessage(data);
        else if (early.push(data) > MAX_EARLY_FRAMES) raw.close();
    });
    raw.addEventListener('close', () => channel.onClose?.());
    return channel;
}

/** One `RTCPeerConnection`, from the first note to the open channel. */
class Connection {
    opened = false;
    private readonly pc: RTCPeerConnection;
    private readonly side: LinkSide;
    private timer: ReturnType<typeof setTimeout>;
    private readonly events: ConnectionEvents;
    private channel: PeerChannel | null = null;
    private remoteSet = false;
    private iceQueue: (RTCIceCandidateInit | null)[] = [];
    private closed = false;
    /** Descriptions are applied one after the other. */
    private chain: Promise<void> = Promise.resolve();

    constructor(side: LinkSide, config: RTCConfiguration, events: ConnectionEvents) {
        this.side = side;
        this.events = events;
        this.pc = new RTCPeerConnection(config);
        this.timer = setTimeout(() => this.end(), side === 'offerer' ? ANSWER_TIMEOUT_MS : ATTEMPT_TIMEOUT_MS);
        this.pc.addEventListener('icecandidate', (event) => {
            events.note({ kind: 'ice', candidate: event.candidate ? event.candidate.toJSON() : null });
        });
        this.pc.addEventListener('connectionstatechange', () => {
            if (this.pc.connectionState === 'failed' || this.pc.connectionState === 'closed') this.end();
        });
        if (side === 'answerer') {
            this.pc.addEventListener('datachannel', (event) => {
                if (event.channel.label === CHANNEL_LABEL && event.channel.ordered && !this.opened) this.use(event.channel);
                else event.channel.close();
            });
        }
    }

    offer(clientId: number): void {
        this.use(this.pc.createDataChannel(CHANNEL_LABEL, { ordered: true }));
        this.run(async () => {
            await this.pc.setLocalDescription(await this.pc.createOffer());
            this.events.note({ kind: 'offer', sdp: this.pc.localDescription?.sdp ?? '', client: clientId });
        });
    }

    answer(sdp: string): void {
        this.run(async () => {
            await this.pc.setRemoteDescription({ type: 'offer', sdp });
            await this.pc.setLocalDescription(await this.pc.createAnswer());
            this.events.note({ kind: 'answer', sdp: this.pc.localDescription?.sdp ?? '' });
            await this.flushIce();
        });
    }

    accept(sdp: string): void {
        this.run(async () => {
            if (this.pc.signalingState !== 'have-local-offer') return;
            clearTimeout(this.timer);
            this.timer = setTimeout(() => this.end(), ATTEMPT_TIMEOUT_MS);
            await this.pc.setRemoteDescription({ type: 'answer', sdp });
            await this.flushIce();
        });
    }

    ice(candidate: RTCIceCandidateInit | null): void {
        if (!this.remoteSet) {
            if (this.iceQueue.length < MAX_ICE_QUEUE) this.iceQueue.push(candidate);
            return;
        }
        this.run(() => this.addIce(candidate));
    }

    /** Ends it; `events.ended` is called once. */
    end(): void {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.timer);
        this.pc.close();
        // Closing the connection closes the channel without an event.
        this.channel?.onClose?.();
        this.events.ended();
    }

    private use(raw: RTCDataChannel): void {
        const channel = wrapChannel(raw);
        this.channel = channel;
        const open = () => {
            if (this.closed || this.opened) return;
            this.opened = true;
            clearTimeout(this.timer);
            const local = sdpFingerprints(this.pc.localDescription?.sdp ?? '');
            const remote = sdpFingerprints(this.pc.remoteDescription?.sdp ?? '');
            const [offerer, answerer] = this.side === 'offerer' ? [local, remote] : [remote, local];
            this.events.open(channel, { side: this.side, offerer, answerer });
        };
        raw.addEventListener('close', () => this.end());
        if (raw.readyState === 'open') open();
        else raw.addEventListener('open', open, { once: true });
    }

    private run(step: () => Promise<void>): void {
        this.chain = this.chain.then(() => (this.closed ? undefined : step())).catch((err: unknown) => {
            // An SDP this browser does not take; trying again would not help.
            if (!this.closed) console.warn('[collab] could not negotiate with a peer', err);
            this.end();
        });
    }

    private async flushIce(): Promise<void> {
        this.remoteSet = true;
        const queued = this.iceQueue;
        this.iceQueue = [];
        for (const candidate of queued) await this.addIce(candidate);
    }

    private async addIce(candidate: RTCIceCandidateInit | null): Promise<void> {
        try {
            await this.pc.addIceCandidate(candidate ?? undefined);
        } catch (err) {
            // One candidate this browser cannot use; the others may do.
            console.warn('[collab] ignored a network candidate', err);
        }
    }
}

interface ConnectionEvents {
    note(note: SignalNote): void;
    open(channel: PeerChannel, binding: ChannelBinding): void;
    ended(): void;
}

interface RemotePeer {
    connection: Connection | null;
    /** We joined after it, so we call. */
    caller: boolean;
    attempts: number;
    /** Its doc client id, once it has said that we are connected already. */
    client: number | null;
    retry: ReturnType<typeof setTimeout> | null;
}

class RtcConnector implements RoomConnector {
    private readonly options: RtcConnectorOptions;
    private readonly signalling: Signalling;
    private readonly peers = new Map<string, RemotePeer>();
    /** Connections whose peer id is void (the relay restarted): still good. */
    private readonly detached = new Set<Connection>();
    private readonly blocked = new Set<string>();
    private readonly incoming = new TokenBucket(LIMITS.connections, () => performance.now());
    private closed = false;

    constructor(options: RtcConnectorOptions) {
        this.options = options;
        this.signalling = new Signalling({
            url: options.signalUrl,
            keys: options.keys,
            createSocket: options.createSocket,
            handlers: {
                onStatus: (status) => options.handlers.onStatus(status),
                onJoined: (peers) => this.onJoined(peers),
                onPeer: (id) => this.add(id, false),
                onLeft: (id) => this.remove(id),
                onNote: (from, note) => this.onNote(from, note),
            },
        });
    }

    block(peer: string): void {
        this.blocked.add(peer);
        this.peers.get(peer)?.connection?.end();
    }

    close(): void {
        this.closed = true;
        this.signalling.close();
        for (const id of [...this.peers.keys()]) this.remove(id, true);
        for (const connection of [...this.detached]) connection.end();
    }

    private onJoined(ids: string[]): void {
        // A new join: the ids of the last one mean nothing now.
        for (const id of [...this.peers.keys()]) this.remove(id);
        for (const id of ids.slice(0, LIMITS.roomSize - 1)) {
            this.add(id, true);
            this.call(id);
        }
    }

    private add(id: string, caller: boolean): void {
        if (this.peers.has(id) || this.peers.size >= LIMITS.roomSize - 1) return;
        this.peers.set(id, { connection: null, caller, attempts: 0, client: null, retry: null });
    }

    /** The peer's signalling is gone. A connection that works outlives it. */
    private remove(id: string, force = false): void {
        const peer = this.peers.get(id);
        if (!peer) return;
        this.peers.delete(id);
        if (peer.retry !== null) clearTimeout(peer.retry);
        const { connection } = peer;
        if (connection?.opened && !force) this.detached.add(connection);
        else connection?.end();
        this.report();
    }

    private call(id: string): void {
        const peer = this.peers.get(id);
        if (!peer || peer.connection || this.blocked.has(id) || this.closed) return;
        peer.attempts++;
        const connection = this.connect(id, peer, 'offerer');
        connection.offer(this.options.clientId);
    }

    private connect(id: string, peer: RemotePeer, side: LinkSide): Connection {
        const { iceServers, certificates } = this.options;
        const connection: Connection = new Connection(side, { iceServers, certificates }, {
            note: (note) => {
                if (peer.connection === connection) this.signalling.send(id, note);
            },
            open: (channel, binding) => {
                peer.attempts = 0;
                this.report();
                this.options.handlers.onChannel(id, channel, binding);
            },
            ended: () => {
                this.detached.delete(connection);
                if (peer.connection === connection) peer.connection = null;
                this.report();
                this.callAgain();
            },
        });
        peer.connection = connection;
        this.report();
        return connection;
    }

    /** After a connection ended: call every peer that is ours to call and has none. */
    private callAgain(): void {
        if (this.closed) return;
        for (const [id, peer] of this.peers) {
            if (!peer.caller || peer.connection || peer.retry !== null || peer.attempts >= MAX_ATTEMPTS || this.blocked.has(id)) continue;
            if (peer.client !== null && this.options.handlers.isLinked(peer.client)) continue;
            peer.retry = setTimeout(() => {
                peer.retry = null;
                this.call(id);
            }, RETRY_MS * 2 ** peer.attempts);
        }
    }

    private onNote(from: string, note: SignalNote): void {
        if (this.closed || this.blocked.has(from)) return;
        if (note.kind === 'offer') {
            this.add(from, false);
            const peer = this.peers.get(from);
            if (!peer || peer.caller) return;
            if (this.options.handlers.isLinked(note.client)) {
                this.signalling.send(from, { kind: 'linked', client: this.options.clientId });
                return;
            }
            if (!this.incoming.take()) return;
            const old = peer.connection;
            peer.connection = null;
            old?.end();
            this.connect(from, peer, 'answerer').answer(note.sdp);
            return;
        }
        const peer = this.peers.get(from);
        const connection = peer?.connection;
        if (!connection) return;
        if (note.kind === 'ice') connection.ice(note.candidate);
        else if (!peer.caller) return;
        else if (note.kind === 'answer') connection.accept(note.sdp);
        else {
            // It still has our connection from before the relay went away.
            peer.client = note.client;
            peer.attempts--;
            connection.end();
        }
    }

    private report(): void {
        let connecting = 0;
        let unreachable = 0;
        for (const [id, peer] of this.peers) {
            if (this.blocked.has(id)) continue;
            if (peer.connection) connecting += peer.connection.opened ? 0 : 1;
            else if (peer.attempts >= MAX_ATTEMPTS) unreachable++;
        }
        this.options.handlers.onReach(connecting, unreachable);
    }
}

export function createRtcConnector(options: RtcConnectorOptions): RoomConnector {
    return new RtcConnector(options);
}
