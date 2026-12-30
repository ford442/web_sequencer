/**
 * One connection to one peer (docs/collab.md, "The handshake on a data
 * channel"): proves both ends have the room secret, finds out whether the
 * other may edit, then carries sealed messages both ways within the limits.
 *
 * It knows nothing about WebRTC beyond "a message channel with a fingerprint
 * at each end", so tests run it over an in-memory pair.
 */

import { concatBytes, ownBytes, randomBytes, utf8, type Bytes } from './bytes';
import { LIMITS, PeerViolation, TokenBucket, senderRate, type ViolationReason } from './limits';
import { SealedStream, deriveAesKey, openRandom, sealRandom, type RoomKeys, type RoomRole } from './roomKeys';
import { MESSAGE, Reassembler, decodeTimes, encodeTimes, frames, messageCap, type MessageType } from './wire';

export type LinkSide = 'offerer' | 'answerer';

/** The part of an ordered, reliable `RTCDataChannel` a link uses. */
export interface PeerChannel {
    send(data: Bytes): void;
    readonly bufferedAmount: number;
    /** Resolves once the send buffer has room again (or the channel closed). */
    drained(): Promise<void>;
    close(): void;
    /** Set by the link. */
    onMessage: ((data: Uint8Array) => void) | null;
    onClose: (() => void) | null;
}

/** What identifies a connection: the DTLS certificate at each end. */
export interface ChannelBinding {
    side: LinkSide;
    offerer: string;
    answerer: string;
}

export interface LinkPeer {
    /** Doc client id. */
    clientId: number;
    role: RoomRole;
}

export interface PeerLinkHandlers {
    /** The handshake is done. Return false to end the connection quietly (already linked to that peer). */
    onReady(peer: LinkPeer): boolean;
    /** A message that is not the link's own business. A thrown `PeerViolation` drops the peer. */
    onMessage(type: MessageType, payload: Bytes): void;
    /** Once, however it ended. `violation` is set when the peer broke the rules. */
    onClosed(violation: ViolationReason | null): void;
}

export interface PeerLinkOptions {
    channel: PeerChannel;
    keys: RoomKeys;
    binding: ChannelBinding;
    clientId: number;
    handlers: PeerLinkHandlers;
    now?: () => number;
}

const PROTOCOL_VERSION = 1;
const HELLO_BYTES = 38;
const SEND_BUFFER_BYTES = 1024 * 1024;
const PING_BURST = 8;
const PING_BURST_MS = 150;
const PING_EVERY_MS = 5000;
const CLOCK_SAMPLES = 16;

const other = (side: LinkSide): LinkSide => (side === 'offerer' ? 'answerer' : 'offerer');

interface QueuedMessage {
    type: MessageType;
    /** Made when it is sent, so a ping carries the time it left. */
    payload: () => Uint8Array;
    bytes: number;
}

export class PeerLink {
    /** Set once the handshake is done. */
    peer: LinkPeer | null = null;

    private readonly channel: PeerChannel;
    private readonly keys: RoomKeys;
    private readonly binding: ChannelBinding;
    private readonly clientId: number;
    private readonly handlers: PeerLinkHandlers;
    private readonly now: () => number;
    private readonly frameBucket: TokenBucket;
    private readonly byteBucket: TokenBucket;
    private readonly presenceBucket: TokenBucket;
    private readonly pingBucket: TokenBucket;
    private readonly syncBucket: TokenBucket;
    private readonly sendFrames: TokenBucket;
    private readonly sendBytes: TokenBucket;
    private readonly reassembler = new Reassembler();
    private readonly handshakeTimer: ReturnType<typeof setTimeout>;
    private pingTimer: ReturnType<typeof setTimeout> | null = null;
    private pings = 0;
    /** When each ping still unanswered left. */
    private readonly pingsOut = new Set<number>();
    private samples: { offset: number; rtt: number }[] = [];
    private inbound: Promise<void> = Promise.resolve();
    private readonly queue: QueuedMessage[] = [];
    private queuedBytes = 0;
    private pumping = false;
    private closed = false;
    private myHello: Bytes | null = null;
    private transcript: Bytes | null = null;
    private outStream: SealedStream | null = null;
    private inStream: SealedStream | null = null;
    private claimed: LinkPeer | null = null;

    constructor(options: PeerLinkOptions) {
        this.channel = options.channel;
        this.keys = options.keys;
        this.binding = options.binding;
        this.clientId = options.clientId;
        this.handlers = options.handlers;
        this.now = options.now ?? (() => performance.now());
        this.frameBucket = new TokenBucket(LIMITS.frames, this.now);
        this.byteBucket = new TokenBucket(LIMITS.bytes, this.now);
        this.presenceBucket = new TokenBucket(LIMITS.presence, this.now);
        this.pingBucket = new TokenBucket(LIMITS.pings, this.now);
        this.syncBucket = new TokenBucket(LIMITS.syncRequests, this.now);
        this.sendFrames = new TokenBucket(senderRate(LIMITS.frames), this.now);
        this.sendBytes = new TokenBucket(senderRate(LIMITS.bytes), this.now);
        this.handshakeTimer = setTimeout(() => this.fail(new PeerViolation('handshake-timeout')), LIMITS.handshakeMs);
        this.channel.onMessage = this.onFrame;
        this.channel.onClose = () => this.finish(null);
        // The offerer speaks first. Chromium can drop what reaches an offerer
        // whose channel has not reported open yet, so the answerer says nothing
        // until it has the offerer's HELLO, which proves that it has.
        if (this.binding.side === 'offerer') {
            const hello = this.sendHello();
            // Nothing is read before our own HELLO exists: the transcript needs both.
            this.inbound = hello;
            hello.catch((err: unknown) => this.fail(err));
        }
    }

    /**
     * Queue a message. Presence still waiting is replaced by newer presence:
     * only the last one matters.
     */
    send(type: MessageType, payload: Uint8Array | (() => Uint8Array)): void {
        if (this.closed) return;
        const make = typeof payload === 'function' ? payload : () => payload;
        const bytes = typeof payload === 'function' ? 32 : payload.byteLength;
        if (type === MESSAGE.presence) {
            const waiting = this.queue.find((m) => m.type === type);
            if (waiting) {
                waiting.payload = make;
                return;
            }
        }
        this.queue.push({ type, payload: make, bytes });
        this.queuedBytes += bytes;
        if (this.queuedBytes > LIMITS.queuedBytes) {
            this.fail(new PeerViolation('too-slow', `${this.queuedBytes} bytes waiting`));
            return;
        }
        void this.pump();
    }

    /**
     * What to add to this clock (`now`) to get the peer's, in milliseconds:
     * the sample with the shortest round trip, which bounds the error to half
     * of it. Null before the first answer.
     */
    clockOffset(): number | null {
        return this.bestSample()?.offset ?? null;
    }

    roundTripMs(): number | null {
        return this.bestSample()?.rtt ?? null;
    }

    /** Leave, telling the peer. */
    close(): void {
        if (this.closed) return;
        const stream = this.outStream;
        if (!stream || !this.peer) {
            this.finish(null);
            return;
        }
        const [frame] = frames(MESSAGE.bye, new Uint8Array(0));
        // Only when nothing is being sent: a frame in the middle of a message would read as a violation.
        const say = this.pumping ? Promise.resolve() : stream.seal(frame).then((sealed) => this.channel.send(sealed));
        this.stop();
        void say.catch(() => undefined).then(() => this.channel.close());
        this.handlers.onClosed(null);
    }

    /** End the connection because of `err`. */
    fail(err: unknown): void {
        if (this.closed) return;
        const violation = err instanceof PeerViolation ? err : new PeerViolation('malformed', String(err));
        console.warn(`[collab] dropped a peer: ${violation.message}`);
        this.finish(violation.reason);
    }

    // ---- handshake ----

    private async sendHello(): Promise<void> {
        const hello = new Uint8Array(HELLO_BYTES);
        hello[0] = PROTOCOL_VERSION;
        hello[1] = this.keys.role === 'editor' ? 1 : 0;
        new DataView(hello.buffer).setUint32(2, this.clientId);
        hello.set(randomBytes(32), 6);
        this.myHello = hello;
        const sealed = await sealRandom(this.keys.helloKey, hello, this.helloAad(this.binding.side));
        if (!this.closed) this.channel.send(sealed);
    }

    private helloAad(from: LinkSide): Bytes {
        return utf8(`hyphon-collab/1 hello ${this.keys.roomId} ${from}`);
    }

    private async readHello(frame: Uint8Array): Promise<void> {
        const { side, offerer, answerer } = this.binding;
        const hello = await openRandom(this.keys.helloKey, frame, this.helloAad(other(side)));
        if (!hello) throw new PeerViolation('bad-secret');
        if (side === 'answerer') await this.sendHello();
        if (hello[0] !== PROTOCOL_VERSION) throw new PeerViolation('version', `peer speaks ${hello[0]}`);
        const mine = this.myHello;
        if (hello.byteLength !== HELLO_BYTES || !mine) throw new PeerViolation('malformed', 'hello');
        const clientId = new DataView(hello.buffer).getUint32(2);
        if (clientId === this.clientId) throw new PeerViolation('malformed', 'our own client id');
        const [first, second] = side === 'offerer' ? [mine, hello] : [hello, mine];
        const text = utf8(`hyphon-collab/1 link\n${this.keys.roomId}\n${offerer}\n${answerer}\n`);
        const transcript = new Uint8Array(await crypto.subtle.digest('SHA-256', concatBytes(text, first, second)));
        const streamKey = (from: LinkSide, usage: KeyUsage) =>
            deriveAesKey(this.keys.sessionSecret, transcript, `from ${from}`, [usage]);
        const [outKey, inKey] = await Promise.all([streamKey(side, 'encrypt'), streamKey(other(side), 'decrypt')]);
        this.transcript = transcript;
        this.claimed = { clientId, role: hello[1] === 1 ? 'editor' : 'viewer' };
        this.inStream = new SealedStream(inKey);
        const signature = this.keys.sign ? await this.keys.sign(this.signedBytes(side)) : new Uint8Array(0);
        this.outStream = new SealedStream(outKey);
        // AUTH goes first; whatever was queued meanwhile follows.
        this.queue.unshift({ type: MESSAGE.auth, payload: () => signature, bytes: 0 });
        void this.pump();
    }

    private signedBytes(from: LinkSide): Bytes {
        return concatBytes(utf8(`hyphon-collab/1 editor ${from}\n`), this.transcript ?? new Uint8Array(0));
    }

    private async readAuth(signature: Bytes): Promise<void> {
        const claimed = this.claimed;
        if (!claimed) throw new PeerViolation('malformed', 'auth before hello');
        if (claimed.role === 'editor') {
            const valid = signature.byteLength === 64
                && (await this.keys.verify(signature, this.signedBytes(other(this.binding.side))).catch(() => false));
            if (!valid) throw new PeerViolation('bad-signature');
        }
        if (this.closed) return;
        clearTimeout(this.handshakeTimer);
        this.peer = claimed;
        if (!this.handlers.onReady(claimed)) {
            this.close();
            return;
        }
        this.schedulePing();
    }

    // ---- receiving ----

    private readonly onFrame = (data: Uint8Array): void => {
        if (this.closed) return;
        const arrived = this.now();
        // Before anything is decrypted or kept.
        if (data.byteLength > LIMITS.frameBytes) return this.fail(new PeerViolation('oversized', `frame of ${data.byteLength} bytes`));
        if (!this.frameBucket.take() || !this.byteBucket.take(data.byteLength)) return this.fail(new PeerViolation('rate'));
        const frame = ownBytes(data);
        this.inbound = this.inbound.then(() => this.readFrame(frame, arrived)).catch((err: unknown) => this.fail(err));
    };

    private async readFrame(frame: Bytes, arrived: number): Promise<void> {
        if (this.closed) return;
        const stream = this.inStream;
        if (!stream) return this.readHello(frame);
        const plain = await stream.open(frame).catch(() => {
            throw new PeerViolation('malformed', 'frame does not open');
        });
        if (this.closed) return;
        const message = this.reassembler.push(plain);
        if (!message) return;
        const { type, payload } = message;
        if (!this.peer) {
            if (type !== MESSAGE.auth) throw new PeerViolation('malformed', 'message before auth');
            return this.readAuth(payload);
        }
        switch (type) {
            case MESSAGE.auth:
                throw new PeerViolation('malformed', 'second auth');
            case MESSAGE.bye:
                this.finish(null);
                return;
            case MESSAGE.ping: {
                if (!this.pingBucket.take()) throw new PeerViolation('rate', 'pings');
                const [sent] = decodeTimes(payload, 1);
                this.send(MESSAGE.pong, () => encodeTimes(sent, arrived, this.now()));
                return;
            }
            case MESSAGE.pong: {
                const [sent, there, back] = decodeTimes(payload, 3);
                this.addSample(sent, there, back, arrived);
                return;
            }
            case MESSAGE.presence:
                if (!this.presenceBucket.take()) throw new PeerViolation('rate', 'presence');
                break;
            case MESSAGE.syncRequest:
                if (!this.syncBucket.take()) throw new PeerViolation('rate', 'sync requests');
                break;
        }
        this.handlers.onMessage(type, payload);
    }

    // ---- clock ----

    private bestSample() {
        return this.samples.reduce<{ offset: number; rtt: number } | null>((best, s) => (best && best.rtt <= s.rtt ? best : s), null);
    }

    private addSample(sent: number, there: number, back: number, arrived: number): void {
        const rtt = arrived - sent - (back - there);
        if (!this.pingsOut.delete(sent) || back < there || rtt < 0) throw new PeerViolation('malformed', 'pong');
        this.samples.push({ offset: (there - sent + (back - arrived)) / 2, rtt });
        if (this.samples.length > CLOCK_SAMPLES) this.samples.shift();
    }

    private schedulePing(): void {
        this.send(MESSAGE.ping, () => {
            const at = this.now();
            this.pingsOut.add(at);
            return encodeTimes(at);
        });
        this.pings++;
        this.pingTimer = setTimeout(() => this.schedulePing(), this.pings < PING_BURST ? PING_BURST_MS : PING_EVERY_MS);
    }

    // ---- sending ----

    /** Sends the queue, one message at a time, no faster than the peer accepts. */
    private async pump(): Promise<void> {
        const stream = this.outStream;
        if (this.pumping || !stream) return;
        this.pumping = true;
        try {
            for (let message = this.queue.shift(); message && !this.isClosed(); message = this.queue.shift()) {
                const payload = message.payload();
                if (payload.byteLength > messageCap(message.type)) {
                    console.warn(`[collab] a message of ${payload.byteLength} bytes is too large to send`);
                } else {
                    for (const frame of frames(message.type, payload)) {
                        await this.waitForTurn(frame.byteLength + SealedStream.OVERHEAD);
                        const sealed = await stream.seal(frame);
                        if (this.isClosed()) return;
                        this.channel.send(sealed);
                    }
                }
                this.queuedBytes -= message.bytes;
            }
        } catch (err) {
            // The channel closed under us; its close event says the same.
            if (!this.isClosed()) console.warn('[collab] could not send to a peer', err);
            this.finish(null);
        } finally {
            this.pumping = false;
        }
    }

    private async waitForTurn(bytes: number): Promise<void> {
        for (let ms = this.turnWait(bytes); ms > 0 && !this.closed; ms = this.turnWait(bytes)) {
            await new Promise((resolve) => setTimeout(resolve, ms));
        }
        this.sendFrames.take();
        this.sendBytes.take(bytes);
        while (this.channel.bufferedAmount > SEND_BUFFER_BYTES && !this.closed) await this.channel.drained();
    }

    private turnWait(bytes: number): number {
        return Math.max(this.sendFrames.waitMs(), this.sendBytes.waitMs(bytes));
    }

    /** Read through a call: `closed` changes while the pump awaits. */
    private isClosed(): boolean {
        return this.closed;
    }

    private stop(): void {
        this.closed = true;
        clearTimeout(this.handshakeTimer);
        if (this.pingTimer !== null) clearTimeout(this.pingTimer);
        this.channel.onMessage = null;
        this.channel.onClose = null;
        this.queue.length = 0;
    }

    private finish(violation: ViolationReason | null): void {
        if (this.closed) return;
        this.stop();
        this.channel.close();
        this.handlers.onClosed(violation);
    }
}
