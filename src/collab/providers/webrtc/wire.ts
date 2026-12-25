/**
 * What goes over a data channel once a frame is opened (docs/collab.md).
 *
 * A message is a type and a payload. It is cut into frames of at most
 * `LIMITS.frameBytes` (sealed), because browsers differ in the largest message
 * a data channel takes:
 *
 *   first frame   u8 1, u8 type, u32le payload length, payload bytes
 *   next frames   u8 0, payload bytes
 *
 * The length is checked against the type's cap before anything is kept, so a
 * peer cannot make us buffer more than one message of that size.
 */

import { concatBytes, ownBytes, type Bytes } from './bytes';
import { LIMITS, PeerViolation } from './limits';
import { SealedStream } from './roomKeys';

export const MESSAGE = {
    /** The editor signature (or nothing, for a viewer). Always first. */
    auth: 1,
    /** My state vector: send me what I lack. */
    syncRequest: 2,
    /** The answer to a sync request: a Yjs update, possibly empty. */
    state: 3,
    /** An edit, as it happens. */
    update: 4,
    /** JSON, or nothing to show nothing. */
    presence: 5,
    ping: 6,
    pong: 7,
    /** Leaving on purpose. */
    bye: 8,
} as const;

export type MessageType = (typeof MESSAGE)[keyof typeof MESSAGE];

const MESSAGE_CAPS: Readonly<Record<MessageType, number>> = {
    [MESSAGE.auth]: 64,
    [MESSAGE.syncRequest]: LIMITS.smallMessageBytes,
    [MESSAGE.state]: LIMITS.messageBytes,
    [MESSAGE.update]: LIMITS.messageBytes,
    [MESSAGE.presence]: LIMITS.presenceBytes,
    [MESSAGE.ping]: 8,
    [MESSAGE.pong]: 24,
    [MESSAGE.bye]: 0,
};

const FIRST = 1;
const NEXT = 0;
const FIRST_HEADER = 6;
const NEXT_HEADER = 1;
/** Plaintext that fits one sealed frame. */
const PLAIN_FRAME_BYTES = LIMITS.frameBytes - SealedStream.OVERHEAD;

export interface WireMessage {
    type: MessageType;
    payload: Bytes;
}

/** Largest payload `type` may carry. */
export const messageCap = (type: MessageType): number => MESSAGE_CAPS[type];

/** The plaintext frames of one message, in order. */
export function* frames(type: MessageType, payload: Uint8Array): Generator<Bytes> {
    const head = new Uint8Array(FIRST_HEADER);
    head[0] = FIRST;
    head[1] = type;
    new DataView(head.buffer).setUint32(2, payload.byteLength, true);
    let at = Math.min(payload.byteLength, PLAIN_FRAME_BYTES - FIRST_HEADER);
    yield concatBytes(head, payload.subarray(0, at));
    while (at < payload.byteLength) {
        const end = Math.min(payload.byteLength, at + PLAIN_FRAME_BYTES - NEXT_HEADER);
        yield concatBytes(new Uint8Array([NEXT]), payload.subarray(at, end));
        at = end;
    }
}

function isMessageType(type: number): type is MessageType {
    return Object.prototype.hasOwnProperty.call(MESSAGE_CAPS, type);
}

/** Puts one connection's frames back together. Throws `PeerViolation` on anything else. */
export class Reassembler {
    private current: { type: MessageType; total: number; got: number; parts: Bytes[] } | null = null;

    /** The message this frame completes, or null while more is coming. */
    push(frame: Bytes): WireMessage | null {
        const kind = frame[0];
        if (kind === FIRST) {
            if (this.current) throw new PeerViolation('malformed', 'a message inside a message');
            if (frame.byteLength < FIRST_HEADER) throw new PeerViolation('malformed', 'short frame');
            const type = frame[1];
            if (!isMessageType(type)) throw new PeerViolation('malformed', `message type ${type}`);
            const total = new DataView(frame.buffer, frame.byteOffset).getUint32(2, true);
            if (total > MESSAGE_CAPS[type]) throw new PeerViolation('oversized', `${total} bytes of type ${type}`);
            this.current = { type, total, got: 0, parts: [] };
            return this.add(frame.subarray(FIRST_HEADER), true);
        }
        if (kind !== NEXT || !this.current) throw new PeerViolation('malformed', 'unexpected frame');
        return this.add(frame.subarray(NEXT_HEADER), false);
    }

    private add(part: Bytes, first: boolean): WireMessage | null {
        const message = this.current;
        if (!message) return null;
        if (part.byteLength === 0 && !(first && message.total === 0)) throw new PeerViolation('malformed', 'empty frame');
        message.got += part.byteLength;
        if (message.got > message.total) throw new PeerViolation('malformed', 'longer than announced');
        message.parts.push(part);
        if (message.got < message.total) return null;
        this.current = null;
        return {
            type: message.type,
            payload: message.parts.length === 1 ? ownBytes(message.parts[0]) : concatBytes(...message.parts),
        };
    }
}

/** Numbers of a ping or pong. */
export function encodeTimes(...times: number[]): Bytes {
    const out = new Uint8Array(times.length * 8);
    const view = new DataView(out.buffer);
    times.forEach((t, i) => view.setFloat64(i * 8, t, true));
    return out;
}

export function decodeTimes(payload: Bytes, count: number): number[] {
    if (payload.byteLength !== count * 8) throw new PeerViolation('malformed', 'ping size');
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const times = Array.from({ length: count }, (_, i) => view.getFloat64(i * 8, true));
    if (!times.every(Number.isFinite)) throw new PeerViolation('malformed', 'ping time');
    return times;
}
