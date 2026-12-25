/**
 * Room links, and what this tab remembers about the room it is in (#1597 P3).
 * The secret is only ever in the link's fragment; what is kept in
 * sessionStorage is the room id, which the signalling server knows too.
 */

const FRAGMENT_KEY = 'room';
const REJOIN_KEY = 'hyphon:collab:room';
const NAME_KEY = 'hyphon:collab:name';

/** The room secret in a location's hash, or null when it has none. */
export function secretInHash(hash: string): string | null {
    return new URLSearchParams(hash.replace(/^#/, '')).get(FRAGMENT_KEY);
}

/** The link to `secret`'s room, on the page at `base`. */
export function roomLink(secret: string, base: string = location.href): string {
    const url = new URL(base);
    // A shared link opens the room and nothing else this tab was opened with.
    url.search = '?collab=webrtc';
    url.hash = `${FRAGMENT_KEY}=${secret}`;
    return url.href;
}

/** Put the room in the address bar, so that a reload comes back to it (null: take it out). */
export function showRoomInAddress(secret: string | null): void {
    const url = new URL(location.href);
    url.hash = secret === null ? '' : `${FRAGMENT_KEY}=${secret}`;
    history.replaceState(history.state, '', url);
}

/** The room this tab was in before it was reloaded. */
export interface Rejoin {
    roomId: string;
    ownSong: boolean;
}

export function readRejoin(): Rejoin | null {
    try {
        const value = JSON.parse(sessionStorage.getItem(REJOIN_KEY) ?? 'null') as Partial<Rejoin> | null;
        return typeof value?.roomId === 'string' ? { roomId: value.roomId, ownSong: value.ownSong === true } : null;
    } catch {
        return null;
    }
}

export function writeRejoin(rejoin: Rejoin | null): void {
    try {
        if (rejoin) sessionStorage.setItem(REJOIN_KEY, JSON.stringify(rejoin));
        else sessionStorage.removeItem(REJOIN_KEY);
    } catch {
        /* Then a reload asks before it joins again. */
    }
}

export function readName(): string {
    try {
        return localStorage.getItem(NAME_KEY) ?? '';
    } catch {
        return '';
    }
}

export function writeName(name: string): void {
    try {
        localStorage.setItem(NAME_KEY, name);
    } catch {
        /* Asked again next time. */
    }
}
