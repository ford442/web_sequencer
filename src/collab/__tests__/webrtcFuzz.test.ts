/**
 * A hostile peer against the webrtc provider (#1785): whatever it sends, the
 * victim does not throw, its document stays whole, an honest peer in the same
 * room keeps working, and the hostile one is dropped.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import * as Y from 'yjs';
import { createWebrtcProvider, type WebrtcProvider } from '../providers/webrtc';
import { ownBytes, utf8, type Bytes } from '../providers/webrtc/bytes';
import { LIMITS, PeerViolation, TokenBucket } from '../providers/webrtc/limits';
import { createRoomSecret, deriveRoomKeys, type RoomKeys } from '../providers/webrtc/roomKeys';
import { UpdateGuard } from '../providers/webrtc/updateGuard';
import { MESSAGE, Reassembler } from '../providers/webrtc/wire';
import { MAX_CONTROL_LENGTH, MAX_NAME_LENGTH, cleanPeerName, parsePresence } from '../providers/presenceCodec';
import { createRoomHub, hostile, type HostilePeer, type RoomHub } from './roomHub';

let keys: RoomKeys;
const errors: unknown[] = [];
const onRejection = (reason: unknown) => errors.push(reason);

beforeAll(async () => {
    keys = await deriveRoomKeys(await createRoomSecret());
});
beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.on('unhandledRejection', onRejection);
});
afterEach(() => {
    vi.restoreAllMocks();
    process.off('unhandledRejection', onRejection);
    expect(errors.splice(0)).toEqual([]);
});

/** `vi.waitFor` looks every 50 ms, which adds up over hundreds of runs. */
const until = (check: () => void) => vi.waitFor(check, { interval: 1, timeout: 3000 });

/** A song-like document with some history. */
function songDoc(): Y.Doc {
    const doc = new Y.Doc();
    const steps = new Y.Map<unknown>();
    doc.getMap('patterns').set('kick', steps);
    for (let i = 0; i < 32; i++) steps.set(String(i), i % 4 === 0);
    doc.getText('t').insert(0, 'la la la');
    const clips = new Y.Array<unknown>();
    doc.getMap('arrangement').set('clips', clips);
    clips.push([{ id: 'a' }, { id: 'b' }]);
    clips.delete(0);
    return doc;
}

/** Content without the key order, which depends on who wrote first. */
const json = (doc: Y.Doc) => [doc.getMap('patterns').toJSON(), doc.getText('t').toJSON(), doc.getMap('arrangement').toJSON()];

/**
 * The document as somebody who opens it later gets it. Not compared with `doc`
 * itself: an edit in an impossible place ("after X, before what is ahead of X")
 * lands in one that depends on what else was there.
 */
function reload(doc: Y.Doc): Y.Doc {
    const again = new Y.Doc();
    Y.applyUpdate(again, Y.encodeStateAsUpdate(doc));
    for (const { store } of [doc, again]) expect([store.pendingStructs, store.pendingDs]).toEqual([null, null]);
    const [has, had] = [again, doc].map((d) => Y.decodeStateVector(Y.encodeStateVector(d)));
    expect(has).toEqual(had);
    json(again);
    return again;
}

interface Room {
    hub: RoomHub;
    victim: WebrtcProvider;
    victimDoc: Y.Doc;
    friend: WebrtcProvider;
    friendDoc: Y.Doc;
    close(): void;
}

async function openRoom(): Promise<Room> {
    const hub = createRoomHub();
    const victimDoc = songDoc();
    const friendDoc = new Y.Doc();
    const victim = createWebrtcProvider(victimDoc, { keys, connect: hub.connect });
    const friend = createWebrtcProvider(friendDoc, { keys, connect: hub.connect });
    await until(() => expect(json(friendDoc)).toEqual(json(victimDoc)));
    return { hub, victim, victimDoc, friend, friendDoc, close: () => [victim, friend].forEach((p) => p.destroy()) };
}

let edits = 0;
/** The victim's document still takes edits, here and from its friend. */
async function expectHealthy({ victimDoc, friendDoc, victim, friend }: Room): Promise<void> {
    const n = ++edits;
    victimDoc.getMap('patterns').set('check', n);
    friendDoc.getMap('patterns').set('friend', n);
    await until(() => {
        expect(friendDoc.getMap('patterns').get('check')).toBe(n);
        expect(victimDoc.getMap('patterns').get('friend')).toBe(n);
    });
    expect(victim.peers()).toContain(friendDoc.clientID);
    expect(friend.getSnapshot().drops).toEqual([]);
    const again = reload(victimDoc);
    expect(again.getMap('patterns').toJSON()).toMatchObject({ check: n, friend: n });
}

async function enter(room: Room): Promise<HostilePeer> {
    const peer = await hostile(room.hub, 0, keys);
    await until(() => expect(room.victim.peers()).toContain(peer.clientId));
    return peer;
}

const bytes = (max: number) => fc.uint8Array({ maxLength: max }).map(ownBytes);

describe('webrtc provider under a hostile peer', () => {
    it('any frame before the handshake is done drops the sender', async () => {
        const room = await openRoom();
        await fc.assert(fc.asyncProperty(bytes(200), async (frame) => {
            const { channel } = room.hub.dial(0);
            const closed = new Promise<void>((resolve) => { channel.onClose = resolve; });
            channel.onMessage = () => {};
            channel.send(frame);
            await closed;
        }), { numRuns: 100 });
        await expectHealthy(room);
        room.close();
    });

    it('any message, properly sealed, either is valid or drops the sender', async () => {
        const room = await openRoom();
        const warn = vi.mocked(console.warn);
        await fc.assert(fc.asyncProperty(
            fc.array(fc.tuple(fc.oneof(fc.constantFrom(...Object.values(MESSAGE)), fc.integer({ min: 0, max: 255 })), bytes(300)), { minLength: 1, maxLength: 6 }),
            async (messages) => {
                const peer = await enter(room);
                for (const [type, payload] of messages) await peer.message(type, payload);
                // The end, if none of them was: a frame that was never sealed.
                peer.raw(new Uint8Array(1));
                await until(() => expect(peer.closed()).toBe(true));
            },
        ), { numRuns: 200 });
        const reasons = warn.mock.calls.map(([line]) => String(line)).filter((line) => !line.includes('frame does not open'));
        // Most of them were dropped for what they said, and for a reason of ours, not an exception from somewhere.
        expect(reasons.length).toBeGreaterThan(120);
        for (const line of reasons) expect(line).toMatch(/dropped a peer: (malformed|oversized|bad-update|too-much-data)\b(?!.*(TypeError|undefined))/);
        await expectHealthy(room);
        room.close();
    });

    it('damaged framing drops the sender', async () => {
        const room = await openRoom();
        await fc.assert(fc.asyncProperty(fc.array(bytes(40), { minLength: 1, maxLength: 5 }), async (plain) => {
            const peer = await enter(room);
            for (const frame of plain) await peer.plainFrame(frame);
            // Whatever that left open is not completed by a frame that says it goes on for ever.
            await peer.plainFrame(new Uint8Array([1, MESSAGE.update, 255, 255, 255, 255, 0]));
            await until(() => expect(peer.closed()).toBe(true));
        }), { numRuns: 80 });
        await expectHealthy(room);
        room.close();
    });

    it('damaged Yjs updates never reach the document half applied', async () => {
        const room = await openRoom();
        const base = Y.encodeStateAsUpdate(songDoc());
        await fc.assert(fc.asyncProperty(
            fc.array(fc.tuple(fc.nat(), fc.nat({ max: 255 })), { minLength: 1, maxLength: 4 }), fc.nat(),
            async (hits, cut) => {
                const update = ownBytes(cut % 5 === 0 ? base.subarray(0, cut % base.length) : base);
                for (const [at, value] of hits) if (update.length > 0) update[at % update.length] = value;
                const peer = await enter(room);
                await peer.message(MESSAGE.update, update);
                peer.raw(new Uint8Array(1));
                await until(() => expect(peer.closed()).toBe(true));
            },
        ), { numRuns: 150 });
        await expectHealthy(room);
        room.close();
    });

    it.each<[string, string, (peer: HostilePeer, room: Room) => Promise<void> | void]>([
        ['an oversized frame', 'oversized', (peer) => peer.raw(new Uint8Array(LIMITS.frameBytes + 1))],
        ['an oversized update', 'oversized', (peer) => {
            const head = new Uint8Array(7);
            head.set([1, MESSAGE.update]);
            new DataView(head.buffer).setUint32(2, LIMITS.messageBytes + 1, true);
            return peer.plainFrame(head);
        }],
        ['oversized presence', 'oversized', (peer) => peer.message(MESSAGE.presence, new Uint8Array(LIMITS.presenceBytes + 1))],
        ['presence that is not JSON', 'malformed', (peer) => peer.message(MESSAGE.presence, utf8('{'))],
        ['presence of the wrong shape', 'malformed', (peer) => peer.message(MESSAGE.presence, utf8('{"cursor":{"row":1}}'))],
        ['a flood of presence', 'rate', async (peer) => {
            for (let i = 0; i <= LIMITS.presence.burst + 10; i++) await peer.message(MESSAGE.presence, utf8(`{"cursor":{"row":"r","step":${i}}}`));
        }],
        ['a flood of valid, empty updates', 'rate', async (peer) => {
            for (let i = 0; i <= LIMITS.frames.burst * 1.5; i++) await peer.message(MESSAGE.update, new Uint8Array([0, 0]));
        }],
        ['a flood of sync requests', 'rate', async (peer) => {
            for (let i = 0; i <= LIMITS.syncRequests.burst; i++) await peer.message(MESSAGE.syncRequest, new Uint8Array([0]));
        }],
        ['a flood of pings', 'rate', async (peer) => {
            for (let i = 0; i <= LIMITS.pings.burst + 2; i++) await peer.message(MESSAGE.ping, new Uint8Array(8));
        }],
        ['an answer to a ping we did not send', 'malformed', (peer) => peer.message(MESSAGE.pong, new Uint8Array(24))],
        ['a second state for one request', 'malformed', async (peer) => {
            await peer.message(MESSAGE.state, new Uint8Array([0, 0]));
            await peer.message(MESSAGE.state, new Uint8Array([0, 0]));
        }],
        ['a second AUTH', 'malformed', (peer) => peer.message(MESSAGE.auth, new Uint8Array(0))],
        ['an edit in the victim’s name', 'forged-edit', (peer, room) => {
            const doc = new Y.Doc();
            Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.victimDoc));
            doc.clientID = room.victimDoc.clientID;
            doc.getMap('patterns').set('kick', 'gone');
            return peer.message(MESSAGE.update, Y.encodeStateAsUpdate(doc));
        }],
        ['a message before AUTH', 'malformed', async (_peer, room) => {
            const early = await hostile(room.hub, 0, keys, { skipAuth: true });
            await early.message(MESSAGE.update, new Uint8Array([0, 0]));
        }],
    ])('%s: dropped (%s)', async (_what, reason, attack) => {
        const room = await openRoom();
        const peer = await enter(room);
        await attack(peer, room);
        await until(() => expect(room.victim.getSnapshot().drops[0]?.reason).toBe(reason));
        await expectHealthy(room);
        room.close();
    });

    it('a dropped peer stays out, also under a new connection', async () => {
        const room = await openRoom();
        const peer = await enter(room);
        await peer.message(99, new Uint8Array(0));
        await until(() => expect(peer.closed()).toBe(true));
        const again = await hostile(room.hub, 0, keys, { clientId: peer.clientId });
        await until(() => expect(again.closed()).toBe(true));
        expect(room.victim.peers()).toEqual([room.friendDoc.clientID]);
        room.close();
    });
});

/** Yjs's variable-length integer. */
function varUint(n: number): number[] {
    const out: number[] = [];
    for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
    return [...out, n];
}

/** 2n+1 inserts whose conflicts Yjs resolves in quadratic time. */
function slowUpdate(n: number): Bytes {
    const char = (c: string) => [1, c.charCodeAt(0)];
    // One client (7) from clock 0; its first struct is a character in the root type "a".
    const out = [1, ...varUint(2 * n + 1), 7, 0, 4, 1, ...char('a'), ...char('x')];
    const insert = (info: number, clock: number) => out.push(info | 4, 7, ...varUint(clock), ...char('y'));
    for (let i = 0; i < n; i++) insert(0x80, i);
    for (let i = 0; i < n; i++) insert(0x40, n - i);
    out.push(0);
    return new Uint8Array(out);
}

const reasonOf = (admit: () => boolean): string => {
    try {
        return admit() ? 'admitted' : 'incomplete';
    } catch (err) {
        if (err instanceof PeerViolation) return err.reason;
        throw err;
    }
};

describe('UpdateGuard', () => {
    it('gives up on an update that would take minutes to merge, and leaves the document alone', () => {
        const doc = songDoc();
        const before = Y.encodeStateAsUpdate(doc);
        const guard = new UpdateGuard(doc, { ...LIMITS, mergeMs: 100 });
        const update = slowUpdate(40_000);
        expect(update.byteLength).toBeLessThan(600_000);
        const start = performance.now();
        expect(reasonOf(() => guard.admit(update, 'peer'))).toBe('slow-update');
        expect(performance.now() - start).toBeLessThan(2000);
        expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
        // The next honest one is fine, and the spy on the store is gone.
        const honest = new Y.Doc();
        honest.getMap('m').set('k', 1);
        expect(reasonOf(() => guard.admit(Y.encodeStateAsUpdate(honest), 'peer'))).toBe('admitted');
        expect(doc.getMap('m').get('k')).toBe(1);
        guard.destroy();
    });

    it('holds a peer to its budget of merge time', () => {
        const doc = new Y.Doc();
        let t = 0;
        const guard = new UpdateGuard(doc, LIMITS, () => (t += 5));
        const budget = new TokenBucket({ burst: 20, perSecond: 0 }, () => 0);
        const from = new Y.Doc();
        from.getMap('m').set('k', 1);
        const update = Y.encodeStateAsUpdate(from);
        const results = Array.from({ length: 20 }, () => reasonOf(() => guard.admit(update, 'peer', budget)));
        expect(results[0]).toBe('admitted');
        expect(results.at(-1)).toBe('slow-update');
        guard.destroy();
    });

    it('does not take an update that builds on edits it does not have', () => {
        const doc = new Y.Doc();
        const guard = new UpdateGuard(doc);
        const from = new Y.Doc();
        const updates: Uint8Array[] = [];
        from.on('update', (u: Uint8Array) => updates.push(u));
        const text = from.getText('t');
        text.insert(0, 'a');
        text.insert(1, 'b');
        text.delete(1, 1);
        const other = new Y.Doc();
        Y.applyUpdate(other, updates[0]);
        other.getText('t').insert(1, 'c');
        // The next by the same person, a deletion, somebody else's next to it, and two with a hole between them.
        const early = [updates[1], updates[2], Y.encodeStateAsUpdate(other, Y.encodeStateVector(from)), Y.mergeUpdates([updates[1], updates[2]])];
        const before = Y.encodeStateAsUpdate(doc);
        for (const update of early) expect(guard.admit(update, 'peer')).toBe(false);
        expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
        expect(guard.admit(updates[0], 'peer')).toBe(true);
        for (const update of early) expect(guard.admit(update, 'peer')).toBe(true);
        expect(doc.getText('t').toJSON()).toBe('ac');
        guard.destroy();
    });

    it('takes nothing that leaves edits waiting in the document, or stops it from loading again', () => {
        const base = Y.encodeStateAsUpdate(songDoc());
        const outcomes = new Map<string, number>();
        fc.assert(fc.property(
            fc.array(fc.array(fc.tuple(fc.nat(), fc.integer({ min: -3, max: 3 })), { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 5 }),
            (updates) => {
                const doc = songDoc();
                const guard = new UpdateGuard(doc);
                for (const hits of updates) {
                    const update = ownBytes(base);
                    for (const [at, by] of hits) update[at % update.length] += by;
                    const outcome = reasonOf(() => guard.admit(update, 'peer'));
                    outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
                    reload(doc);
                }
                guard.destroy();
            },
        ), { numRuns: 1500 });
        // The run saw each of these often.
        for (const outcome of ['admitted', 'incomplete', 'malformed']) expect(outcomes.get(outcome)).toBeGreaterThan(50);
    });

    it('caps the document', () => {
        const doc = new Y.Doc();
        const guard = new UpdateGuard(doc, { mergeMs: 1000, docBytes: 20_000 });
        const from = new Y.Doc();
        const updates: Uint8Array[] = [];
        from.on('update', (u: Uint8Array) => updates.push(u));
        from.getText('t').insert(0, 'a'.repeat(3000));
        from.getText('t').insert(0, 'c'.repeat(19_000));
        expect(reasonOf(() => guard.admit(updates[0], 'peer'))).toBe('admitted');
        expect(reasonOf(() => guard.admit(updates[1], 'peer'))).toBe('too-much-data');
        expect(doc.getText('t').length).toBe(3000);
        guard.destroy();
    });

    it('keeps up with local edits, also those made in answer to a peer’s', () => {
        const doc = new Y.Doc();
        const guard = new UpdateGuard(doc);
        const from = new Y.Doc();
        doc.getMap('m').observe((_event, transaction) => {
            if (transaction.origin === 'peer') doc.transact(() => doc.getMap('m').set('answer', from.getMap('m').get('n')), 'app');
        });
        for (let n = 0; n < 5; n++) {
            Y.applyUpdate(from, Y.encodeStateAsUpdate(doc));
            from.getMap('m').set('n', n);
            guard.admit(Y.encodeStateAsUpdate(from), 'peer');
        }
        expect(doc.getMap('m').toJSON()).toEqual({ n: 4, answer: 4 });
        expect(doc.store.pendingStructs).toBeNull();
        guard.destroy();
    });
});

describe('parsers', () => {
    it('presence: any JSON gives bounded fields or is refused', () => {
        fc.assert(fc.property(fc.oneof(
            fc.jsonValue(),
            fc.record({ cursor: fc.jsonValue(), control: fc.oneof(fc.string({ maxLength: 300 }), fc.jsonValue()), name: fc.oneof(fc.string({ maxLength: 300, unit: 'binary' }), fc.jsonValue()) }, { requiredKeys: [] }),
        ), (value) => {
            const parsed = parsePresence(value);
            if (!parsed) return;
            expect(Object.keys(parsed).every((k) => ['cursor', 'control', 'name'].includes(k))).toBe(true);
            if (parsed.control !== undefined) expect(parsed.control.length).toBeLessThanOrEqual(MAX_CONTROL_LENGTH);
            if (parsed.name !== undefined) expect([...parsed.name].length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
        }), { numRuns: 1000 });
        expect(cleanPeerName(' A\u202eda\n\u0007  L ')).toBe('A da L');
        expect(cleanPeerName('🎹'.repeat(50))).toBe('🎹'.repeat(MAX_NAME_LENGTH));
    });

    it('frames: any sequence gives messages or a PeerViolation', () => {
        fc.assert(fc.property(fc.array(bytes(50), { maxLength: 8 }), (sequence) => {
            const reassembler = new Reassembler();
            try {
                for (const frame of sequence) reassembler.push(frame);
            } catch (err) {
                expect(err).toBeInstanceOf(PeerViolation);
            }
        }), { numRuns: 1000 });
    });
});
