/**
 * An in-memory room for the webrtc provider's tests: every member is given a
 * channel to every other, as `rtcConnector` does with real connections. The
 * two ends of a channel see the same certificate fingerprints, frames arrive
 * in order and asynchronously, and every frame is kept for inspection.
 *
 * `hostile()` is a peer that does the handshake by itself and then sends
 * whatever a test wants.
 */

import { concatBytes, randomBytes, utf8, type Bytes } from '../providers/webrtc/bytes';
import type { ChannelBinding, LinkSide, PeerChannel } from '../providers/webrtc/peerLink';
import type { ConnectorHandlers, RoomConnector } from '../providers/webrtc/rtcConnector';
import { SealedStream, deriveAesKey, openRandom, sealRandom, type RoomKeys } from '../providers/webrtc/roomKeys';
import { MESSAGE, frames, type MessageType } from '../providers/webrtc/wire';

interface End {
    channel: PeerChannel;
    closed: boolean;
}

export interface RoomHub {
    connect: (handlers: ConnectorHandlers) => RoomConnector;
    /** Every frame sent over any channel. */
    sent: Uint8Array[];
    /** Changes a frame on its way (tests of tampering). */
    tamper: ((frame: Uint8Array) => Uint8Array[]) | null;
    /** A channel to a member that joined with `connect`, and the member's key for it. */
    dial(member: number): { channel: PeerChannel; binding: ChannelBinding; key: string };
    /** Keys each member blocked. */
    blocked: string[][];
}

export function createChannelPair(hub: Pick<RoomHub, 'sent' | 'tamper'>): [PeerChannel, PeerChannel] {
    const make = (): End => ({
        closed: false,
        channel: { send: () => {}, bufferedAmount: 0, drained: () => Promise.resolve(), close: () => {}, onMessage: null, onClose: null },
    });
    const ends = [make(), make()];
    ends.forEach((end, i) => {
        const far = ends[1 - i];
        end.channel.send = (data) => {
            if (end.closed) throw new Error('channel is closed');
            const copy = data.slice();
            hub.sent.push(copy);
            for (const frame of hub.tamper ? hub.tamper(copy) : [copy]) {
                setTimeout(() => {
                    if (!far.closed) far.channel.onMessage?.(frame);
                }, 0);
            }
        };
        end.channel.close = () => {
            if (end.closed) return;
            end.closed = true;
            setTimeout(() => {
                if (far.closed) return;
                far.closed = true;
                far.channel.onClose?.();
            }, 0);
        };
    });
    return [ends[0].channel, ends[1].channel];
}

let certificates = 0;

export function createRoomHub(): RoomHub {
    const members: { handlers: ConnectorHandlers; closed: boolean }[] = [];
    const hub: RoomHub = {
        sent: [],
        tamper: null,
        blocked: [],
        dial(member) {
            const [mine, theirs] = createChannelPair(hub);
            const [offerer, answerer] = [`sha-256 ${++certificates}`, `sha-256 ${++certificates}`];
            const key = `peer-${certificates}`;
            members[member].handlers.onChannel(key, theirs, { side: 'answerer', offerer, answerer });
            return { channel: mine, binding: { side: 'offerer', offerer, answerer }, key };
        },
        connect(handlers) {
            const self = { handlers, closed: false };
            const index = members.push(self) - 1;
            hub.blocked.push([]);
            setTimeout(() => {
                if (self.closed) return;
                handlers.onStatus('open');
                members.slice(0, index).forEach((member, i) => {
                    if (member.closed) return;
                    const { channel, binding, key } = hub.dial(i);
                    handlers.onChannel(key, channel, binding);
                });
            }, 0);
            return {
                block: (key) => void hub.blocked[index].push(key),
                close: () => {
                    self.closed = true;
                },
            };
        },
    };
    return hub;
}

export interface HostilePeer {
    clientId: number;
    /** Resolves once the victim's side of the handshake is through. */
    ready: Promise<void>;
    closed: () => boolean;
    /** Sealed properly, then sent. Any number will do as a type. */
    message(type: number, payload: Uint8Array): Promise<void>;
    plainFrame(frame: Bytes): Promise<void>;
    /** Sent as it is. */
    raw(frame: Bytes): void;
    /** Message types the victim sent, in order. */
    received: number[];
}

export interface HostileOptions {
    clientId?: number;
    role?: 'editor' | 'viewer';
    /** Signs the handshake; defaults to the keys' own. */
    signature?: (signed: Bytes) => Promise<Bytes>;
    version?: number;
    skipAuth?: boolean;
}

/** Joins as a peer that keeps to no rule but the sealing. */
export async function hostile(hub: RoomHub, member: number, keys: RoomKeys, options: HostileOptions = {}): Promise<HostilePeer> {
    const { channel, binding } = hub.dial(member);
    const clientId = options.clientId ?? 1 + Math.floor(Math.random() * 0xfffffffe);
    const role = options.role ?? keys.role;
    let closed = false;
    channel.onClose = () => {
        closed = true;
    };
    const aad = (from: LinkSide) => utf8(`hyphon-collab/1 hello ${keys.roomId} ${from}`);
    const hello = new Uint8Array(38);
    hello[0] = options.version ?? 1;
    hello[1] = role === 'editor' ? 1 : 0;
    new DataView(hello.buffer).setUint32(2, clientId);
    hello.set(randomBytes(32), 6);

    const inbox: Uint8Array[] = [];
    let wake: (() => void) | null = null;
    channel.onMessage = (data) => {
        inbox.push(data);
        wake?.();
    };
    const next = async (): Promise<Uint8Array> => {
        while (inbox.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
        return inbox.shift()!;
    };

    channel.send(await sealRandom(keys.helloKey, hello, aad('offerer')));
    const received: number[] = [];
    let markReady: () => void = () => {};
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    let out: SealedStream | null = null;
    const started = (async () => {
        const theirs = await openRandom(keys.helloKey, await next(), aad('answerer'));
        if (!theirs) return;
        const transcript = new Uint8Array(await crypto.subtle.digest('SHA-256', concatBytes(
            utf8(`hyphon-collab/1 link\n${keys.roomId}\n${binding.offerer}\n${binding.answerer}\n`), hello, theirs)));
        const inbound = new SealedStream(await deriveAesKey(keys.sessionSecret, transcript, 'from answerer', ['decrypt']));
        out = new SealedStream(await deriveAesKey(keys.sessionSecret, transcript, 'from offerer', ['encrypt']));
        const signed = concatBytes(utf8('hyphon-collab/1 editor offerer\n'), transcript);
        const sign = options.signature ?? keys.sign ?? (() => Promise.resolve(new Uint8Array(0)));
        if (!options.skipAuth) {
            for (const frame of frames(MESSAGE.auth, await sign(signed))) {
                const sealed = await out.seal(frame);
                if (!closed) channel.send(sealed);
            }
        }
        void (async () => {
            for (;;) {
                const plain = await inbound.open(new Uint8Array(await next()));
                if (plain[0] === 1) received.push(plain[1]);
                // Its first message after AUTH: it has let us in.
                if (received.length > 1) markReady();
            }
        })().catch(() => undefined);
    })();
    const plainFrame = async (frame: Bytes) => {
        await started;
        if (!out || closed) return;
        const sealed = await out.seal(frame);
        if (!closed) channel.send(sealed);
    };
    return {
        clientId,
        ready,
        received,
        closed: () => closed,
        plainFrame,
        raw: (frame) => {
            if (!closed) channel.send(frame);
        },
        message: async (type, payload) => {
            for (const frame of frames(type as MessageType, payload)) await plainFrame(frame);
        },
    };
}
