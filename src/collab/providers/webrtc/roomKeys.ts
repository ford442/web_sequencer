/**
 * The room secret and the keys made from it (docs/collab.md, "Who can join").
 *
 * The secret is three values made by whoever shares the song and carried in
 * the link's fragment: a view secret, and an Ed25519 key pair whose private
 * half only the editor link has. Everything else is HKDF of the view secret,
 * salted with the public key.
 */

import { concatBytes, fromBase64Url, ownBytes, randomBytes, toBase64Url, utf8, type Bytes } from './bytes';

const VIEW_BYTES = 32;
const KEY_BYTES = 32;
const LABEL = 'hyphon-collab/1 ';

export type RoomRole = 'editor' | 'viewer';

export interface RoomSecret {
    view: Bytes;
    publicKey: Bytes;
    /** Null in a view-only link. */
    signingKey: Bytes | null;
}

export interface RoomKeys {
    role: RoomRole;
    /** What the signalling server knows the room by. */
    roomId: string;
    signalKey: CryptoKey;
    helloKey: CryptoKey;
    /** Input for each connection's own keys. */
    sessionSecret: CryptoKey;
    /** Sign as an editor; null for a viewer. */
    sign: ((data: Bytes) => Promise<Bytes>) | null;
    verify(signature: Bytes, data: Bytes): Promise<boolean>;
}

const ED25519 = { name: 'Ed25519' } as const;

/** A new room. Rejects in a browser without Ed25519 in WebCrypto. */
export async function createRoomSecret(): Promise<RoomSecret> {
    const pair = (await crypto.subtle.generateKey(ED25519, true, ['sign', 'verify'])) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const signingKey = fromBase64Url(jwk.d ?? '');
    const publicKey = fromBase64Url(jwk.x ?? '');
    if (signingKey?.byteLength !== KEY_BYTES || publicKey?.byteLength !== KEY_BYTES) {
        throw new Error('This browser cannot export an Ed25519 key');
    }
    return { view: randomBytes(VIEW_BYTES), publicKey, signingKey };
}

/** `e.<...>` or, for `role` viewer, `v.<...>` without the signing key. */
export function encodeRoomSecret(secret: RoomSecret, role: RoomRole): string {
    if (role === 'viewer') return `v.${toBase64Url(concatBytes(secret.view, secret.publicKey))}`;
    if (!secret.signingKey) throw new Error('A view-only link cannot make an editor link');
    return `e.${toBase64Url(concatBytes(secret.view, secret.publicKey, secret.signingKey))}`;
}

export function decodeRoomSecret(text: string): RoomSecret | null {
    const editor = text.startsWith('e.');
    if (!editor && !text.startsWith('v.')) return null;
    const bytes = fromBase64Url(text.slice(2));
    if (bytes?.byteLength !== VIEW_BYTES + KEY_BYTES * (editor ? 2 : 1)) return null;
    const at = VIEW_BYTES + KEY_BYTES;
    return {
        view: bytes.slice(0, VIEW_BYTES),
        publicKey: bytes.slice(VIEW_BYTES, at),
        signingKey: editor ? bytes.slice(at) : null,
    };
}

async function hkdfKey(secret: Bytes): Promise<CryptoKey> {
    return crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits', 'deriveKey']);
}

const hkdf = (salt: Bytes, label: string) => ({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8(LABEL + label) });

/** An AES-256-GCM key from `secret`. */
export function deriveAesKey(secret: CryptoKey, salt: Bytes, label: string, usages: KeyUsage[]): Promise<CryptoKey> {
    return crypto.subtle.deriveKey(hkdf(salt, label), secret, { name: 'AES-GCM', length: 256 }, false, usages);
}

export async function deriveRoomKeys(secret: RoomSecret): Promise<RoomKeys> {
    const { publicKey, signingKey } = secret;
    const root = await hkdfKey(secret.view);
    const bits = async (label: string, length: number) =>
        new Uint8Array(await crypto.subtle.deriveBits(hkdf(publicKey, label), root, length));
    const [roomId, signalKey, helloKey, sessionBits, verifyKey] = await Promise.all([
        bits('room-id', 128),
        deriveAesKey(root, publicKey, 'signal', ['encrypt', 'decrypt']),
        deriveAesKey(root, publicKey, 'hello', ['encrypt', 'decrypt']),
        bits('session', 256),
        crypto.subtle.importKey('raw', publicKey, ED25519, false, ['verify']),
    ]);
    let sign: RoomKeys['sign'] = null;
    if (signingKey) {
        const jwk: JsonWebKey = { kty: 'OKP', crv: 'Ed25519', d: toBase64Url(signingKey), x: toBase64Url(publicKey) };
        const key = await crypto.subtle.importKey('jwk', jwk, ED25519, false, ['sign']);
        sign = async (data) => new Uint8Array(await crypto.subtle.sign(ED25519, key, data));
    }
    return {
        role: sign ? 'editor' : 'viewer',
        roomId: toBase64Url(roomId),
        signalKey,
        helloKey,
        sessionSecret: await hkdfKey(sessionBits),
        sign,
        verify: (signature, data) => crypto.subtle.verify(ED25519, verifyKey, signature, data),
    };
}

const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Bytes `sealRandom` adds. */
export const RANDOM_SEAL_OVERHEAD = IV_BYTES + TAG_BYTES;

/** AES-GCM with a random IV in front. For the few messages of a handshake, not for a stream. */
export async function sealRandom(key: CryptoKey, plain: Bytes, aad: Bytes): Promise<Bytes> {
    const iv = randomBytes(IV_BYTES);
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plain);
    return concatBytes(iv, new Uint8Array(sealed));
}

/** The plaintext, or null when it was not sealed with this key and `aad`. */
export async function openRandom(key: CryptoKey, sealed: Uint8Array, aad: Bytes): Promise<Bytes | null> {
    if (sealed.byteLength < RANDOM_SEAL_OVERHEAD) return null;
    const own = ownBytes(sealed);
    try {
        const plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: own.subarray(0, IV_BYTES), additionalData: aad },
            key,
            own.subarray(IV_BYTES),
        );
        return new Uint8Array(plain);
    } catch {
        return null;
    }
}

/** One direction of a connection: AES-GCM with a counter as IV, so order and replay are checked too. */
export class SealedStream {
    /** Bytes sealing adds to a frame. */
    static readonly OVERHEAD = TAG_BYTES;
    private readonly key: CryptoKey;
    private counter = 0;

    constructor(key: CryptoKey) {
        this.key = key;
    }

    async seal(plain: Bytes): Promise<Bytes> {
        const iv = this.nextIv();
        return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, plain));
    }

    /** Rejects when the frame is altered, repeated or out of order. */
    async open(sealed: Bytes): Promise<Bytes> {
        const iv = this.nextIv();
        return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, this.key, sealed));
    }

    private nextIv(): Bytes {
        const iv = new Uint8Array(IV_BYTES);
        new DataView(iv.buffer).setBigUint64(4, BigInt(this.counter++));
        return iv;
    }
}
