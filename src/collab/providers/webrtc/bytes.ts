/** Byte helpers for the room's keys, links and frames. */

/** Bytes over a plain ArrayBuffer, which is what WebCrypto and data channels take. */
export type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();

export const utf8 = (text: string): Bytes => ownBytes(encoder.encode(text));

export function concatBytes(...parts: Uint8Array[]): Bytes {
    const out = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.byteLength;
    }
    return out;
}

/** `bytes` over a buffer of its own. */
export function ownBytes(bytes: Uint8Array): Bytes {
    const out = new Uint8Array(bytes.byteLength);
    out.set(bytes);
    return out;
}

export function randomBytes(length: number): Bytes {
    return crypto.getRandomValues(new Uint8Array(length));
}

export function toBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** The bytes, or null when `text` is not base64url. */
export function fromBase64Url(text: string): Bytes | null {
    if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
    try {
        const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
        return out;
    } catch {
        return null;
    }
}
