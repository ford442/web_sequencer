import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createWebrtcProvider, type WebrtcProvider } from '../providers/webrtc';
import { utf8 } from '../providers/webrtc/bytes';
import { LIMITS, TokenBucket } from '../providers/webrtc/limits';
import {
    createRoomSecret, decodeRoomSecret, deriveRoomKeys, encodeRoomSecret, type RoomKeys, type RoomSecret,
} from '../providers/webrtc/roomKeys';
import { PeerLink, type ChannelBinding, type LinkPeer, type PeerChannel } from '../providers/webrtc/peerLink';
import { sdpFingerprints } from '../providers/webrtc/rtcConnector';
import { MESSAGE, Reassembler, frames } from '../providers/webrtc/wire';
import { createChannelPair, createRoomHub, hostile, type RoomHub } from './roomHub';

let secret: RoomSecret;
let editor: RoomKeys;
let viewer: RoomKeys;
let rooms: WebrtcProvider[] = [];

beforeAll(async () => {
    secret = await createRoomSecret();
    editor = await deriveRoomKeys(secret);
    viewer = await deriveRoomKeys(decodeRoomSecret(encodeRoomSecret(secret, 'viewer'))!);
});

beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    for (const room of rooms) room.destroy();
    rooms = [];
    vi.restoreAllMocks();
});

function join(hub: RoomHub, keys = editor, doc = new Y.Doc(), now?: () => number) {
    const provider = createWebrtcProvider(doc, { keys, connect: hub.connect, now });
    rooms.push(provider);
    return { doc, provider };
}

const text = (doc: Y.Doc) => doc.getText('t').toJSON();
const linked = (...ps: WebrtcProvider[]) =>
    vi.waitFor(() => ps.forEach((p) => expect(p.peers()).toHaveLength(ps.length - 1)));
const lastDrop = (p: WebrtcProvider) => p.getSnapshot().drops[0]?.reason;

describe('room secret', () => {
    it('round-trips both links; a view-only link holds no signing key', () => {
        const e = encodeRoomSecret(secret, 'editor');
        const v = encodeRoomSecret(secret, 'viewer');
        expect(decodeRoomSecret(e)).toEqual(secret);
        expect(decodeRoomSecret(v)).toEqual({ ...secret, signingKey: null });
        expect(e.length).toBeGreaterThan(v.length);
        expect(() => encodeRoomSecret(decodeRoomSecret(v)!, 'editor')).toThrow(/view-only/);
        for (const bad of ['', 'e.', 'x.abc', `v.${e.slice(2)}`, `e.${v.slice(2)}`, `${v}!`]) expect(decodeRoomSecret(bad)).toBeNull();
    });

    it('gives both links the same room id, and another public key another room', async () => {
        expect(viewer.roomId).toBe(editor.roomId);
        expect(editor.roomId).toMatch(/^[A-Za-z0-9_-]{22}$/);
        expect([editor.role, viewer.role]).toEqual(['editor', 'viewer']);
        const swapped = await deriveRoomKeys({ ...secret, signingKey: null, publicKey: (await createRoomSecret()).publicKey });
        expect(swapped.roomId).not.toBe(editor.roomId);
    });
});

describe('webrtc provider', () => {
    it('gives a peer that joins later the whole doc, and takes what it had', async () => {
        const hub = createRoomHub();
        const a = join(hub);
        a.doc.getText('t').insert(0, 'from a. ');
        const late = new Y.Doc();
        late.getMap('m').set('k', 'from late');
        const b = join(hub, editor, late);
        await linked(a.provider, b.provider);
        await vi.waitFor(() => {
            expect(text(b.doc)).toBe('from a. ');
            expect(a.doc.getMap('m').get('k')).toBe('from late');
        });
        expect([a.provider.synced, b.provider.synced]).toEqual([true, true]);
        expect(await b.provider.whenSynced(0)).toBe(true);
        expect(b.provider.getSnapshot()).toMatchObject({
            signalling: 'open', peers: [{ clientId: a.doc.clientID, role: 'editor', name: null }], drops: [], tooLarge: false,
        });
    });

    it('relays edits live, converges on concurrent ones, and does not echo', async () => {
        const hub = createRoomHub();
        const peers = [join(hub), join(hub), join(hub)];
        await linked(...peers.map((p) => p.provider));
        peers.forEach(({ doc }, i) => doc.getText('t').insert(0, 'ABC'[i]));
        await vi.waitFor(() => {
            expect(text(peers[0].doc)).toHaveLength(3);
            expect(new Set(peers.map((p) => text(p.doc))).size).toBe(1);
        });
        const before = hub.sent.length;
        peers[0].doc.getMap('m').set('x', 1);
        await vi.waitFor(() => expect(peers[2].doc.getMap('m').get('x')).toBe(1));
        await new Promise((resolve) => setTimeout(resolve, 60));
        // One frame to each of the two others (pings and presence aside).
        expect(hub.sent.slice(before).filter((f) => f.byteLength > 45).length).toBeLessThanOrEqual(2 + 6);
    });

    it('an edit on top of one that has not arrived brings both', async () => {
        const hub = createRoomHub();
        const a = join(hub);
        const c = join(hub);
        a.doc.getText('t').insert(0, 'a');
        await linked(a.provider, c.provider);
        await vi.waitFor(() => expect(text(c.doc)).toBe('a'));
        // Somebody whom only C is connected to; C does not pass others' edits on.
        const b = new Y.Doc();
        for (const n of ['1', '2']) {
            Y.applyUpdate(b, Y.encodeStateAsUpdate(c.doc));
            b.getText('t').insert(b.getText('t').length, `b${n}`);
            Y.applyUpdate(c.doc, Y.encodeStateAsUpdate(b), c.provider);
            c.doc.getText('t').insert(c.doc.getText('t').length, `c${n}`);
            await vi.waitFor(() => expect(text(a.doc)).toBe(text(c.doc)));
        }
        expect(text(a.doc)).toBe('ab1c1b2c2');
        expect(a.doc.store.pendingStructs).toBeNull();
        expect(a.provider.getSnapshot().drops).toEqual([]);
    });

    it('carries a document larger than one frame', async () => {
        const hub = createRoomHub();
        const a = join(hub);
        const big = Array.from({ length: 60_000 }, (_, i) => String.fromCharCode(33 + (i * 7919) % 90)).join('');
        a.doc.getText('t').insert(0, big);
        const b = join(hub);
        await vi.waitFor(() => expect(text(b.doc)).toBe(big));
        expect(Math.max(...hub.sent.map((f) => f.byteLength))).toBe(LIMITS.frameBytes);
    });

    it('shows presence with its name, and drops it when the peer leaves', async () => {
        const hub = createRoomHub();
        const a = join(hub);
        const b = join(hub);
        a.provider.setPresence({ cursor: { row: 'kick', step: 3 }, name: 'Ada' });
        await vi.waitFor(() => expect(b.provider.presence().get(a.doc.clientID)).toEqual({ cursor: { row: 'kick', step: 3 }, name: 'Ada' }));
        expect(b.provider.getSnapshot().peers).toEqual([{ clientId: a.doc.clientID, role: 'editor', name: 'Ada' }]);
        a.provider.setPresence({ cursor: null, control: 'knob:synthA/cutoff', name: 'Ada' });
        await vi.waitFor(() => expect(b.provider.presence().get(a.doc.clientID)?.control).toBe('knob:synthA/cutoff'));
        a.provider.destroy();
        await vi.waitFor(() => expect(b.provider.peers()).toEqual([]));
        expect(b.provider.presence().size).toBe(0);
        expect(b.provider.getSnapshot().drops).toEqual([]);
    });

    it('sends nothing readable: no song text, no names, no secret', async () => {
        const hub = createRoomHub();
        const a = join(hub);
        a.doc.getText('t').insert(0, 'PLAINTEXT-LYRIC');
        a.provider.setPresence({ cursor: null, name: 'PLAINTEXT-NAME' });
        const b = join(hub);
        await vi.waitFor(() => expect(b.provider.getSnapshot().peers[0]?.name).toBe('PLAINTEXT-NAME'));
        expect(text(b.doc)).toBe('PLAINTEXT-LYRIC');
        for (const frame of hub.sent) expect(new TextDecoder().decode(frame)).not.toContain('PLAINTEXT');
    });

    it('estimates the other clock from pings', async () => {
        const hub = createRoomHub();
        const a = join(hub);
        const b = join(hub, editor, new Y.Doc(), () => performance.now() + 5000);
        await vi.waitFor(() => expect(b.provider.clockOffset(a.doc.clientID)).not.toBeNull());
        await vi.waitFor(() => expect(a.provider.clockOffset(b.doc.clientID)).not.toBeNull());
        expect(Math.abs(a.provider.clockOffset(b.doc.clientID)! - 5000)).toBeLessThan(20);
        expect(Math.abs(b.provider.clockOffset(a.doc.clientID)! + 5000)).toBeLessThan(20);
        expect(a.provider.clockOffset(123)).toBeNull();
    });
});

describe('who may do what', () => {
    it('a viewer gets the song and every edit; its own edits stay with it', async () => {
        const hub = createRoomHub();
        const a = join(hub);
        a.doc.getText('t').insert(0, 'song');
        const v = join(hub, viewer);
        await vi.waitFor(() => expect(text(v.doc)).toBe('song'));
        v.doc.getMap('m').set('mine', true);
        a.doc.getText('t').insert(4, '!');
        await vi.waitFor(() => expect(text(v.doc)).toBe('song!'));
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(a.doc.getMap('m').get('mine')).toBeUndefined();
        expect(a.provider.getSnapshot()).toMatchObject({ peers: [{ role: 'viewer' }], drops: [] });
        // Nobody with the song has answered the editor: it is alone with it.
        expect(a.provider.synced).toBe(false);
    });

    it.each([['update', MESSAGE.update], ['state', MESSAGE.state]] as const)('a viewer that sends a %s anyway is dropped', async (_name, type) => {
        const hub = createRoomHub();
        const a = join(hub);
        const bad = await hostile(hub, 0, viewer);
        await vi.waitFor(() => expect(a.provider.peers()).toEqual([bad.clientId]));
        const doc = new Y.Doc();
        doc.getText('t').insert(0, 'defaced');
        await bad.message(type, Y.encodeStateAsUpdate(doc));
        await vi.waitFor(() => expect(lastDrop(a.provider)).toBe('read-only'));
        expect(text(a.doc)).toBe('');
        expect(bad.closed()).toBe(true);
        expect(hub.blocked[0]).toHaveLength(1);
    });

    it('a viewer cannot claim to be an editor, with no signature or with somebody else’s', async () => {
        const hub = createRoomHub();
        const a = join(hub);
        await hostile(hub, 0, viewer, { role: 'editor' });
        await vi.waitFor(() => expect(lastDrop(a.provider)).toBe('bad-signature'));
        const stolen = await editor.sign!(utf8('another connection'));
        await hostile(hub, 0, viewer, { role: 'editor', signature: () => Promise.resolve(stolen) });
        await vi.waitFor(() => expect(a.provider.getSnapshot().drops.map((d) => d.reason)).toEqual(['bad-signature', 'bad-signature']));
        expect(a.provider.peers()).toEqual([]);
    });

    it('somebody with another secret gets nothing but an error', async () => {
        const hub = createRoomHub();
        const a = join(hub);
        a.doc.getText('t').insert(0, 'secret song');
        const other = await deriveRoomKeys(await createRoomSecret());
        const bad = await hostile(hub, 0, { ...other, roomId: editor.roomId });
        await vi.waitFor(() => expect(lastDrop(a.provider)).toBe('bad-secret'));
        expect(bad.received).toEqual([]);
    });

    it('a frame that is altered, repeated or missing ends the connection', async () => {
        for (const tamper of [
            (f: Uint8Array) => [f.map((b, i) => (i === 20 ? b ^ 1 : b))],
            (f: Uint8Array) => [f, f],
            () => [],
        ]) {
            const hub = createRoomHub();
            const a = join(hub);
            const b = join(hub);
            await linked(a.provider, b.provider);
            hub.tamper = tamper;
            a.doc.getMap('m').set('k', 1);
            await new Promise((resolve) => setTimeout(resolve, 60));
            hub.tamper = null;
            a.doc.getMap('m').set('k', 2);
            await vi.waitFor(() => expect(lastDrop(a.provider) ?? lastDrop(b.provider)).toBe('malformed'));
            await vi.waitFor(() => expect([a.provider.peers(), b.provider.peers()]).toEqual([[], []]));
        }
    });

    it('one connection per person: the second is closed, the first stays', async () => {
        const hub = createRoomHub();
        const a = join(hub);
        const first = await hostile(hub, 0, editor, { clientId: 77 });
        await vi.waitFor(() => expect(a.provider.peers()).toEqual([77]));
        const second = await hostile(hub, 0, editor, { clientId: 77 });
        await vi.waitFor(() => expect(second.closed()).toBe(true));
        expect(first.closed()).toBe(false);
        expect(a.provider.getSnapshot().drops).toEqual([]);
    });

    it('drops a peer that speaks another version, or does not finish the handshake', async () => {
        const hub = createRoomHub();
        const a = join(hub);
        await hostile(hub, 0, editor, { version: 9 });
        await vi.waitFor(() => expect(lastDrop(a.provider)).toBe('version'));
        vi.useFakeTimers();
        try {
            hub.dial(0);
            await vi.advanceTimersByTimeAsync(LIMITS.handshakeMs + 1);
        } finally {
            vi.useRealTimers();
        }
        expect(lastDrop(a.provider)).toBe('handshake-timeout');
        // Slow is not hostile: it may try again.
        expect(hub.blocked[0]).toHaveLength(1);
    });
});

describe('wire', () => {
    it('cuts and joins messages of any size', () => {
        for (const size of [0, 1, 16_000, 16_362, 16_363, 100_000]) {
            const payload = new Uint8Array(size).map((_, i) => i % 251);
            const reassembler = new Reassembler();
            const cut = [...frames(MESSAGE.update, payload)];
            const results = cut.map((frame) => reassembler.push(frame));
            expect(results.slice(0, -1).every((r) => r === null)).toBe(true);
            expect(results.at(-1)).toEqual({ type: MESSAGE.update, payload });
        }
    });

    it('a token bucket refills over time and never beyond its burst', () => {
        let t = 0;
        const bucket = new TokenBucket({ burst: 2, perSecond: 1 }, () => t);
        expect([bucket.take(), bucket.take(), bucket.take()]).toEqual([true, true, false]);
        expect(bucket.waitMs()).toBe(1000);
        t = 60_000;
        expect([bucket.take(2), bucket.take()]).toEqual([true, false]);
    });

    it('reads fingerprints whatever their order and case', () => {
        const a = 'v=0\r\na=fingerprint:sha-256 AB:CD\r\nm=application\r\na=fingerprint:SHA-256 ab:cd\r\n';
        expect(sdpFingerprints(a)).toBe('sha-256 AB:CD');
        expect(sdpFingerprints('v=0')).toBe('');
    });
});

describe('the handshake', () => {
    it('loses nothing to an offerer that only starts listening after the answerer has its channel', async () => {
        const [offering, answering] = createChannelPair({ sent: [], tamper: null });
        const violations: unknown[] = [];
        const link = (channel: PeerChannel, side: ChannelBinding['side'], clientId: number) => {
            const ready = vi.fn((_peer: LinkPeer) => true);
            const peerLink = new PeerLink({
                channel,
                binding: { side, offerer: 'sha-256 a', answerer: 'sha-256 b' },
                keys: editor,
                clientId,
                handlers: { onReady: ready, onMessage: () => {}, onClosed: (violation) => void violations.push(violation) },
            });
            return { peerLink, ready };
        };

        const answerer = link(answering, 'answerer', 2);
        // Whatever the answerer says now reaches nobody.
        await new Promise((resolve) => setTimeout(resolve, 50));
        const offerer = link(offering, 'offerer', 1);

        await vi.waitFor(() => {
            expect(offerer.ready).toHaveBeenCalled();
            expect(answerer.ready).toHaveBeenCalled();
        });
        expect(violations).toEqual([]);
        offerer.peerLink.close();
        answerer.peerLink.close();
    });
});
