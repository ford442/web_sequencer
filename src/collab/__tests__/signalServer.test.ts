// @vitest-environment node
import { get } from 'node:http';
import { WebSocket as NodeWebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SIGNAL_LIMITS, startSignalServer, type SignalServer, type SignalServerOptions } from '../../../tools/collab-signal/server.mjs';
import { LIMITS } from '../providers/webrtc/limits';
import { createRoomSecret, decodeRoomSecret, deriveRoomKeys, encodeRoomSecret } from '../providers/webrtc/roomKeys';
import { Signalling, type SignalNote, type SignalSocket, type SignallingHandlers, type SignallingStatus } from '../providers/webrtc/signalling';

const ORIGIN = 'https://app.test';
const ROOM = 'A'.repeat(22);
let cleanup: (() => unknown)[] = [];

afterEach(async () => {
    for (const fn of cleanup.reverse()) await fn();
    cleanup = [];
    vi.restoreAllMocks();
});

async function start(options: SignalServerOptions = {}): Promise<SignalServer> {
    const server = await startSignalServer({ port: 0, origins: [ORIGIN], ...options });
    cleanup.push(() => server.close());
    return server;
}

interface Client {
    socket: NodeWebSocket;
    messages: Record<string, unknown>[];
    send(message: unknown): void;
    next(t: string): Promise<Record<string, unknown>>;
    closed: Promise<number>;
}

async function connect(server: SignalServer, origin: string | undefined = ORIGIN): Promise<Client> {
    const socket = new NodeWebSocket(`ws://127.0.0.1:${server.port}/`, origin ? { origin } : {});
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data: Buffer) => messages.push(JSON.parse(data.toString()) as Record<string, unknown>));
    const closed = new Promise<number>((resolve) => socket.on('close', resolve));
    await new Promise((resolve, reject) => {
        socket.on('open', resolve);
        socket.on('error', reject);
    });
    cleanup.push(() => socket.terminate());
    return {
        socket,
        messages,
        closed,
        send: (message) => socket.send(typeof message === 'string' ? message : JSON.stringify(message)),
        next: (t) => vi.waitFor(() => {
            const found = messages.find((m) => m.t === t);
            if (!found) throw new Error(`no ${t} yet`);
            return found;
        }, { interval: 2 }),
    };
}

async function join(server: SignalServer, room = ROOM): Promise<Client & { id: string }> {
    const client = await connect(server);
    client.send({ t: 'join', v: 1, room });
    return { ...client, id: (await client.next('joined')).id as string };
}

describe('signalling relay', () => {
    it('introduces the people of a room, and passes a note to the one it names', async () => {
        const server = await start();
        const a = await join(server);
        const b = await join(server);
        const c = await join(server);
        const elsewhere = await join(server, 'B'.repeat(22));
        expect((await b.next('joined')).peers).toEqual([a.id]);
        expect((await c.next('joined')).peers).toEqual([a.id, b.id]);
        expect((await a.next('peer')).id).toBe(b.id);
        b.send({ t: 'signal', to: a.id, data: 'c2VhbGVk', extra: 'dropped' });
        expect(await a.next('signal')).toEqual({ t: 'signal', from: b.id, data: 'c2VhbGVk' });
        // Not across rooms.
        elsewhere.send({ t: 'signal', to: a.id, data: 'eA' });
        b.socket.close();
        expect((await a.next('left')).id).toBe(b.id);
        expect(a.messages.filter((m) => m.t === 'signal')).toHaveLength(1);
        expect(c.messages.filter((m) => m.t === 'signal')).toHaveLength(0);
        expect(elsewhere.messages.map((m) => m.t)).toEqual(['joined']);
        [a, c, elsewhere].forEach((client) => client.socket.close());
        await vi.waitFor(() => expect(server.stats()).toEqual({ rooms: 0, sockets: 0 }));
    });

    it('has the room size the client expects, and turns the next one away', async () => {
        expect(SIGNAL_LIMITS.roomSize).toBe(LIMITS.roomSize);
        const server = await start();
        for (let i = 0; i < SIGNAL_LIMITS.roomSize; i++) await join(server);
        const extra = await connect(server);
        extra.send({ t: 'join', v: 1, room: ROOM });
        expect((await extra.next('error')).code).toBe('full');
        await extra.closed;
    });

    it('accepts only the allowed origins; without a list, only this machine’s', async () => {
        const listed = await start();
        await expect(connect(listed, 'https://evil.test')).rejects.toThrow('403');
        await expect(connect(listed, '')).rejects.toThrow('403');
        const local = await start({ origins: null });
        await expect(connect(local, ORIGIN)).rejects.toThrow('403');
        await connect(local, 'http://localhost:5173');
        const statusOf = (path: string) => new Promise((resolve, reject) => {
            get(`http://127.0.0.1:${local.port}${path}`, (response) => {
                response.resume();
                resolve(response.statusCode);
            }).on('error', reject);
        });
        expect([await statusOf('/healthz'), await statusOf('/rooms')]).toEqual([200, 404]);
    });

    it.each<[string, unknown]>([
        ['not JSON', 'nonsense'],
        ['null', 'null'],
        ['another version', { t: 'join', v: 2, room: ROOM }],
        ['a room id that is not one', { t: 'join', v: 1, room: '../../etc/passwd' }],
        ['a note before joining', { t: 'signal', to: 'A'.repeat(16), data: 'eA' }],
        ['an unknown message', { t: 'list' }],
    ])('closes a socket that sends %s', async (_what, message) => {
        const server = await start();
        const client = await connect(server);
        client.send(message);
        expect((await client.next('error')).code).toBe('refused');
        await client.closed;
    });

    it('closes a socket that joins twice, sends clear text, too much or too often', async () => {
        const server = await start();
        const twice = await join(server);
        twice.send({ t: 'join', v: 1, room: 'C'.repeat(22) });
        await twice.closed;
        const clear = await join(server);
        clear.send({ t: 'signal', to: clear.id, data: '{"tempo": 120}' });
        await clear.closed;
        const big = await join(server);
        big.send({ t: 'signal', to: big.id, data: 'x'.repeat(SIGNAL_LIMITS.messageBytes) });
        expect(await big.closed).toBe(1009);
        const flood = await join(server);
        for (let i = 0; i <= SIGNAL_LIMITS.messageBurst + 50; i++) flood.send({ t: 'signal', to: 'A'.repeat(16), data: 'eA' });
        await flood.closed;
        // The server is still there.
        await join(server);
    });
});

describe('signalling client on the relay', () => {
    const createSocket = (url: string) => new NodeWebSocket(url, { origin: ORIGIN }) as unknown as SignalSocket;

    function client(url: string, keys: ConstructorParameters<typeof Signalling>[0]['keys']) {
        const seen = { status: [] as SignallingStatus[], joined: [] as string[][], peers: [] as string[], left: [] as string[], notes: [] as [string, SignalNote][] };
        const handlers: SignallingHandlers = {
            onStatus: (s) => seen.status.push(s),
            onJoined: (p) => seen.joined.push(p),
            onPeer: (id) => seen.peers.push(id),
            onLeft: (id) => seen.left.push(id),
            onNote: (from, note) => seen.notes.push([from, note]),
        };
        const signalling = new Signalling({ url, keys, handlers, createSocket });
        cleanup.push(() => signalling.close());
        return { signalling, seen };
    }

    it('the relay sees no SDP, no address and no secret, and logs nothing', async () => {
        const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
        const written = vi.spyOn(process.stdout, 'write');
        const frames: string[] = [];
        const server = await start({ onFrame: (_direction, frame) => frames.push(frame) });
        const secret = await createRoomSecret();
        const viewer = decodeRoomSecret(encodeRoomSecret(secret, 'viewer'))!;
        const url = `ws://127.0.0.1:${server.port}/`;
        const a = client(url, await deriveRoomKeys(secret));
        await vi.waitFor(() => expect(a.seen.joined).toEqual([[]]));
        const b = client(url, await deriveRoomKeys(viewer));
        await vi.waitFor(() => expect(a.seen.peers).toHaveLength(1));
        const [bId] = a.seen.peers;
        const [[aId]] = b.seen.joined;
        const offer: SignalNote = { kind: 'offer', sdp: 'v=0 SDP-MARKER a=fingerprint', client: 42 };
        const ice: SignalNote = { kind: 'ice', candidate: { candidate: 'candidate:1 1 udp 1 203.0.113.7 5000 typ host' } };
        b.signalling.send(aId, offer);
        b.signalling.send(aId, ice);
        await vi.waitFor(() => expect(a.seen.notes).toEqual([[bId, offer], [bId, ice]]));

        expect(frames.length).toBeGreaterThan(6);
        for (const frame of frames) {
            expect(frame).not.toMatch(/SDP-MARKER|fingerprint|candidate|203\.0\.113|offer/);
            const message = JSON.parse(frame) as Record<string, unknown>;
            // Every field the relay handles is an id, a list of ids, or ciphertext.
            expect(Object.keys(message).every((k) => ['t', 'v', 'room', 'id', 'peers', 'to', 'from', 'data'].includes(k))).toBe(true);
        }
        for (const log of logs) expect(log).not.toHaveBeenCalled();
        expect(written).not.toHaveBeenCalled();
    });

    it('ignores a note the relay moved to another peer, or made up', async () => {
        const server = await start();
        const keys = await deriveRoomKeys(await createRoomSecret());
        const url = `ws://127.0.0.1:${server.port}/`;
        const a = client(url, keys);
        await vi.waitFor(() => expect(a.seen.joined).toHaveLength(1));
        // Somebody who knows the room id but not the secret.
        const outsider = await join(server, keys.roomId);
        const [[aId]] = [(await outsider.next('joined')).peers as string[]];
        const b = client(url, keys);
        await vi.waitFor(() => expect(b.seen.joined).toHaveLength(1));
        b.signalling.send(outsider.id, { kind: 'answer', sdp: 'for the outsider' });
        const captured = await outsider.next('signal');
        outsider.send({ t: 'signal', to: aId, data: captured.data });
        outsider.send({ t: 'signal', to: aId, data: 'AAAA' });
        b.signalling.send(aId, { kind: 'answer', sdp: 'real' });
        await vi.waitFor(() => expect(a.seen.notes).toHaveLength(1));
        expect(a.seen.notes[0][1]).toEqual({ kind: 'answer', sdp: 'real' });
    });

    it('joins again by itself when the relay restarts, and stops when the room is full', async () => {
        const server = await start();
        const keys = await deriveRoomKeys(await createRoomSecret());
        const a = client(`ws://127.0.0.1:${server.port}/`, keys);
        await vi.waitFor(() => expect(a.seen.status).toEqual(['connecting', 'open']));
        await server.close();
        await vi.waitFor(() => expect(a.seen.status).toEqual(['connecting', 'open', 'connecting']));
        const again = await start({ port: server.port });
        await vi.waitFor(() => expect(a.seen.joined).toHaveLength(2), { timeout: 4000 });
        for (let i = 1; i < SIGNAL_LIMITS.roomSize; i++) await join(again, keys.roomId);
        const late = client(`ws://127.0.0.1:${server.port}/`, keys);
        await vi.waitFor(() => expect(late.seen.status.at(-1)).toBe('full'));
    });
});
