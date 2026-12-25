/**
 * Where rooms meet (#1597 P3): the signalling relay (`tools/collab-signal`) and
 * the STUN/TURN servers. Set when the app is built; a developer can override
 * them for one browser in localStorage. Not by a query parameter: a link
 * must not be able to choose the server its reader connects to.
 */

export interface RoomConfig {
    signalUrl: string;
    iceServers: RTCIceServer[];
}

export const SIGNAL_URL_KEY = 'hyphon:collab:signal-url';
export const ICE_SERVERS_KEY = 'hyphon:collab:ice-servers';

const DEV_SIGNAL_URL = 'ws://localhost:8787';
const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
];

export interface RoomConfigSource {
    signalUrl?: string;
    iceServers?: string;
    dev: boolean;
    stored(key: string): string | null;
}

const fromBuild = (): RoomConfigSource => ({
    signalUrl: import.meta.env.VITE_COLLAB_SIGNAL_URL,
    iceServers: import.meta.env.VITE_COLLAB_ICE_SERVERS,
    dev: import.meta.env.DEV,
    stored: (key) => {
        try {
            return localStorage.getItem(key);
        } catch {
            return null;
        }
    },
});

function socketUrl(text: string | null | undefined): string | null {
    if (!text) return null;
    try {
        const { protocol, href } = new URL(text);
        return protocol === 'wss:' || protocol === 'ws:' ? href : null;
    } catch {
        return null;
    }
}

function iceServerList(text: string | null | undefined): RTCIceServer[] | null {
    if (!text) return null;
    try {
        const list = JSON.parse(text) as unknown;
        const valid = Array.isArray(list) && list.every((server: unknown) => {
            const urls = (server as { urls?: unknown } | null)?.urls;
            return typeof urls === 'string' || (Array.isArray(urls) && urls.every((url) => typeof url === 'string'));
        });
        return valid ? (list as RTCIceServer[]) : null;
    } catch {
        return null;
    }
}

/** Null when this build names no signalling relay: there is nowhere to meet. */
export function readRoomConfig(source: RoomConfigSource = fromBuild()): RoomConfig | null {
    const signalUrl = socketUrl(source.stored(SIGNAL_URL_KEY))
        ?? socketUrl(source.signalUrl)
        ?? (source.dev ? DEV_SIGNAL_URL : null);
    if (!signalUrl) return null;
    return {
        signalUrl,
        iceServers: iceServerList(source.stored(ICE_SERVERS_KEY)) ?? iceServerList(source.iceServers) ?? DEFAULT_ICE_SERVERS,
    };
}
