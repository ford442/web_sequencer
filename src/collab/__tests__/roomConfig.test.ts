import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ICE_SERVERS_KEY, SIGNAL_URL_KEY, readRoomConfig, type RoomConfigSource } from '../room/roomConfig';
import { readRejoin, roomLink, secretInHash, showRoomInAddress, writeRejoin } from '../room/roomLink';
import { connectionText, dropText, openErrorText } from '../room/roomText';

const source = (over: Partial<RoomConfigSource> = {}, stored: Record<string, string> = {}): RoomConfigSource => ({
    dev: false, stored: (key) => stored[key] ?? null, ...over,
});

describe('readRoomConfig', () => {
    it('has nowhere to meet unless the build says so, except in dev', () => {
        expect(readRoomConfig(source())).toBeNull();
        expect(readRoomConfig(source({ dev: true }))?.signalUrl).toBe('ws://localhost:8787');
        expect(readRoomConfig(source({ dev: true, signalUrl: 'wss://a.example/collab' }))?.signalUrl).toBe('wss://a.example/collab');
        expect(readRoomConfig(source({ signalUrl: 'https://a.example' }))).toBeNull();
        expect(readRoomConfig(source({ signalUrl: 'nonsense' }))).toBeNull();
    });

    it('uses STUN unless told otherwise', () => {
        const signalUrl = 'wss://a.example/';
        expect(readRoomConfig(source({ signalUrl }))?.iceServers[0].urls).toContain('stun:stun.cloudflare.com:3478');
        const turn = [{ urls: 'turn:t.example', username: 'u', credential: 'c' }];
        expect(readRoomConfig(source({ signalUrl, iceServers: JSON.stringify(turn) }))?.iceServers).toEqual(turn);
        for (const bad of ['{', '{}', '[1]', '[{"urls":[1]}]']) {
            expect(readRoomConfig(source({ signalUrl, iceServers: bad }))?.iceServers[0].urls).toContain('stun:stun.cloudflare.com:3478');
        }
    });

    it('lets one browser override both', () => {
        const stored = { [SIGNAL_URL_KEY]: 'ws://localhost:9999', [ICE_SERVERS_KEY]: '[]' };
        expect(readRoomConfig(source({ signalUrl: 'wss://a.example/' }, stored))).toEqual({ signalUrl: 'ws://localhost:9999/', iceServers: [] });
    });
});

describe('room links', () => {
    beforeEach(() => history.replaceState(null, '', '/app/?collab=webrtc&e2e=1'));
    afterEach(() => {
        history.replaceState(null, '', '/');
        sessionStorage.clear();
    });

    it('carry the secret in the fragment, and nothing of this tab', () => {
        const link = new URL(roomLink('e.abc_-', 'https://daw.example/app/?e2e=1&project=mine#x'));
        expect(link.href).toBe('https://daw.example/app/?collab=webrtc#room=e.abc_-');
        expect(secretInHash(link.hash)).toBe('e.abc_-');
        expect(secretInHash('')).toBeNull();
        expect(secretInHash('#other')).toBeNull();
    });

    it('go into the address and out of it without a navigation', () => {
        const before = history.length;
        showRoomInAddress('v.abc');
        expect(location.search + location.hash).toBe('?collab=webrtc&e2e=1#room=v.abc');
        showRoomInAddress(null);
        expect(location.hash).toBe('');
        expect(history.length).toBe(before);
    });

    it('remember the room by its id', () => {
        expect(readRejoin()).toBeNull();
        writeRejoin({ roomId: 'r', ownSong: true });
        expect(readRejoin()).toEqual({ roomId: 'r', ownSong: true });
        sessionStorage.setItem('hyphon:collab:room', '{"roomId":1}');
        expect(readRejoin()).toBeNull();
        sessionStorage.setItem('hyphon:collab:room', '{');
        expect(readRejoin()).toBeNull();
    });
});

describe('room messages', () => {
    const quiet = { signalling: 'open' as const, peers: [], connecting: 0, unreachable: 0, drops: [], tooLarge: false };

    it('say nothing when there is nothing to say', () => {
        expect(connectionText(quiet)).toEqual([]);
        expect(connectionText({ ...quiet, signalling: 'full', connecting: 2, unreachable: 1 })).toHaveLength(3);
    });

    it('name who was dropped, and why', () => {
        expect(dropText('oversized', 'Ann')).toBe('Ann was disconnected: they sent more at once than is allowed.');
        expect(dropText('bad-secret', null)).toMatch(/^Somebody was disconnected/);
    });

    it('explain a browser that cannot', () => {
        // happy-dom has no WebRTC.
        expect(openErrorText(new Error('x'))).toMatch(/no WebRTC/);
    });
});
