/**
 * The client of the signalling relay (tools/collab-signal/): a WebSocket that
 * carries sealed notes between the browsers of one room until they are
 * connected to each other.
 *
 * The relay is not trusted. Every note is sealed with the room's signalling
 * key and bound to the room and to both peer ids, so a note the relay made up,
 * changed or sent to somebody else does not open, and is ignored.
 */

import { fromBase64Url, toBase64Url, utf8, type Bytes } from './bytes';
import { TokenBucket } from './limits';
import { openRandom, sealRandom, type RoomKeys } from './roomKeys';

export const SIGNAL_VERSION = 1;
const MAX_MESSAGE_CHARS = 32 * 1024;
const RETRY_FIRST_MS = 1000;
const RETRY_LAST_MS = 30_000;
const INCOMING = { burst: 300, perSecond: 50 };

/** What two browsers tell each other through the relay. */
export type SignalNote =
    /** `client` is the sender's doc client id: a peer that is still connected to it says so instead of connecting twice. */
    | { kind: 'offer'; sdp: string; client: number }
    | { kind: 'answer'; sdp: string }
    | { kind: 'ice'; candidate: RTCIceCandidateInit | null }
    | { kind: 'linked'; client: number };

export type SignallingStatus = 'connecting' | 'open' | 'full' | 'refused';

/** The part of `WebSocket` used here (tests pass a fake). */
export interface SignalSocket {
    onopen: (() => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onclose: (() => void) | null;
    send(data: string): void;
    close(): void;
}

export interface SignallingHandlers {
    onStatus(status: SignallingStatus): void;
    /** Joined (again): the peers already in the room. Ids of an earlier join are void. */
    onJoined(peers: string[]): void;
    onPeer(id: string): void;
    onLeft(id: string): void;
    onNote(from: string, note: SignalNote): void;
}

export interface SignallingOptions {
    url: string;
    keys: Pick<RoomKeys, 'roomId' | 'signalKey'>;
    handlers: SignallingHandlers;
    createSocket?: (url: string) => SignalSocket;
}

const isId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);

function parseNote(plain: Bytes): SignalNote | null {
    let value: unknown;
    try {
        value = JSON.parse(new TextDecoder().decode(plain));
    } catch {
        return null;
    }
    if (value === null || typeof value !== 'object') return null;
    const note = value as Record<string, unknown>;
    switch (note.kind) {
        case 'offer':
            return typeof note.sdp === 'string' && typeof note.client === 'number'
                ? { kind: 'offer', sdp: note.sdp, client: note.client }
                : null;
        case 'answer':
            return typeof note.sdp === 'string' ? { kind: 'answer', sdp: note.sdp } : null;
        case 'ice':
            return note.candidate === null || typeof note.candidate === 'object'
                ? { kind: 'ice', candidate: note.candidate as RTCIceCandidateInit | null }
                : null;
        case 'linked':
            return typeof note.client === 'number' ? { kind: 'linked', client: note.client } : null;
        default:
            return null;
    }
}

export class Signalling {
    private readonly options: SignallingOptions;
    private readonly incoming = new TokenBucket(INCOMING, () => performance.now());
    private socket: SignalSocket | null = null;
    /** Our id in the room, given by the relay at each join. */
    private id: string | null = null;
    private failures = 0;
    private retry: ReturnType<typeof setTimeout> | null = null;
    private closed = false;
    /** Sealing and opening are asynchronous; notes keep their order through these. */
    private sending: Promise<void> = Promise.resolve();
    private reading: Promise<void> = Promise.resolve();

    constructor(options: SignallingOptions) {
        this.options = options;
        this.connect();
    }

    send(to: string, note: SignalNote): void {
        this.sending = this.sending.then(async () => {
            const { id, socket } = this;
            if (!id || !socket) return;
            const sealed = await sealRandom(this.options.keys.signalKey, utf8(JSON.stringify(note)), this.aad(id, to));
            if (this.socket === socket) socket.send(JSON.stringify({ t: 'signal', to, data: toBase64Url(sealed) }));
        }).catch((err: unknown) => console.warn('[collab] could not signal a peer', err));
    }

    close(): void {
        this.closed = true;
        if (this.retry !== null) clearTimeout(this.retry);
        this.dropSocket();
    }

    private aad(from: string, to: string): Bytes {
        return utf8(`hyphon-collab/1 signal ${this.options.keys.roomId} ${from} ${to}`);
    }

    private connect(): void {
        this.options.handlers.onStatus('connecting');
        const create = this.options.createSocket ?? ((url: string) => new WebSocket(url) as SignalSocket);
        let socket: SignalSocket;
        try {
            socket = create(this.options.url);
        } catch (err) {
            console.warn('[collab] the signalling address does not work', err);
            this.stop('refused');
            return;
        }
        this.socket = socket;
        socket.onopen = () => socket.send(JSON.stringify({ t: 'join', v: SIGNAL_VERSION, room: this.options.keys.roomId }));
        socket.onclose = () => {
            if (this.socket === socket) this.reconnect();
        };
        socket.onmessage = (event) => {
            if (this.socket === socket) this.onMessage(event.data);
        };
    }

    private reconnect(): void {
        this.dropSocket();
        if (this.closed) return;
        this.options.handlers.onStatus('connecting');
        const wait = Math.min(RETRY_LAST_MS, RETRY_FIRST_MS * 2 ** this.failures++);
        // Spread out, so a restarted relay is not hit by everybody at once.
        this.retry = setTimeout(() => this.connect(), wait * (0.5 + Math.random() / 2));
    }

    private dropSocket(): void {
        const socket = this.socket;
        this.socket = null;
        this.id = null;
        if (!socket) return;
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.close();
    }

    private stop(status: SignallingStatus): void {
        this.close();
        this.options.handlers.onStatus(status);
    }

    private onMessage(data: unknown): void {
        if (typeof data !== 'string' || data.length > MAX_MESSAGE_CHARS || !this.incoming.take()) return;
        let message: Record<string, unknown>;
        try {
            message = JSON.parse(data) as Record<string, unknown>;
        } catch {
            return;
        }
        const { handlers } = this.options;
        switch (message?.t) {
            case 'joined':
                if (!isId(message.id) || !Array.isArray(message.peers)) return;
                this.id = message.id;
                this.failures = 0;
                handlers.onStatus('open');
                handlers.onJoined(message.peers.filter(isId));
                return;
            case 'peer':
                if (isId(message.id)) handlers.onPeer(message.id);
                return;
            case 'left':
                if (isId(message.id)) handlers.onLeft(message.id);
                return;
            case 'signal':
                if (isId(message.from) && typeof message.data === 'string') this.read(message.from, message.data);
                return;
            case 'error':
                if (message.code === 'full') this.stop('full');
                else if (message.code === 'refused') this.stop('refused');
                return;
        }
    }

    private read(from: string, data: string): void {
        this.reading = this.reading.then(async () => {
            const { id } = this;
            const sealed = fromBase64Url(data);
            if (!id || !sealed) return;
            const plain = await openRandom(this.options.keys.signalKey, sealed, this.aad(from, id));
            const note = plain && parseNote(plain);
            // Not from somebody with the room's secret.
            if (note && !this.closed && this.id === id) this.options.handlers.onNote(from, note);
        }).catch((err: unknown) => console.warn('[collab] could not read a signal', err));
    }
}
