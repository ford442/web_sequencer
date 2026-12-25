import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toBase64Url, utf8 } from '../providers/webrtc/bytes';
import { createRoomSecret, deriveRoomKeys, sealRandom, type RoomKeys } from '../providers/webrtc/roomKeys';
import { createRtcConnector, makeCertificates, type RoomConnector } from '../providers/webrtc/rtcConnector';
import type { SignalNote, SignalSocket } from '../providers/webrtc/signalling';

const ME = 'me-000001';
const PEER = 'peer-0001';

class FakePeerConnection extends EventTarget {
    static made: FakePeerConnection[] = [];
    static generateCertificate = vi.fn((_algorithm: unknown) => Promise.resolve('the certificate'));
    readonly config: RTCConfiguration;
    signalingState = 'stable';
    connectionState = 'new';
    localDescription: { sdp: string } | null = null;
    remoteDescription: { sdp: string } | null = null;

    constructor(config: RTCConfiguration) {
        super();
        this.config = config;
        FakePeerConnection.made.push(this);
    }

    createDataChannel = () => Object.assign(new EventTarget(), { readyState: 'connecting' });
    createOffer = () => Promise.resolve({ type: 'offer', sdp: 'offer' });
    setLocalDescription = (description: { sdp: string }) => {
        this.localDescription = description;
        this.signalingState = 'have-local-offer';
        return Promise.resolve();
    };
    setRemoteDescription = (description: { sdp: string }) => {
        this.remoteDescription = description;
        this.signalingState = 'stable';
        return Promise.resolve();
    };
    close() {
        this.signalingState = 'closed';
    }
}

describe('createRtcConnector', () => {
    let keys: RoomKeys;
    let socket: SignalSocket;
    let connector: RoomConnector;
    const sent: string[] = [];
    const made = FakePeerConnection.made;

    beforeEach(async () => {
        keys = await deriveRoomKeys(await createRoomSecret());
        vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        made.length = 0;
        sent.length = 0;
        socket = { onopen: null, onmessage: null, onclose: null, send: (data) => void sent.push(data), close: () => {} };
        connector = createRtcConnector({
            signalUrl: 'ws://relay',
            iceServers: [],
            certificates: await makeCertificates(),
            keys,
            clientId: 1,
            handlers: { onStatus: vi.fn(), onChannel: vi.fn(), onReach: vi.fn(), isLinked: () => false },
            createSocket: () => socket,
        });
        socket.onopen?.();
        socket.onmessage?.({ data: JSON.stringify({ t: 'joined', id: ME, peers: [PEER] }) });
        // JOIN, and the call.
        await vi.waitFor(() => expect(sent).toHaveLength(2));
    });
    afterEach(() => {
        connector.close();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    const note = async (value: SignalNote) => {
        const sealed = await sealRandom(keys.signalKey, utf8(JSON.stringify(value)), utf8(`hyphon-collab/1 signal ${keys.roomId} ${PEER} ${ME}`));
        socket.onmessage?.({ data: JSON.stringify({ t: 'signal', from: PEER, data: toBase64Url(sealed) }) });
    };

    it('calls with the certificate made beforehand', () => {
        expect(FakePeerConnection.generateCertificate).toHaveBeenCalledWith({ name: 'ECDSA', namedCurve: 'P-256' });
        expect(made.map((pc) => pc.config)).toEqual([{ iceServers: [], certificates: ['the certificate'] }]);
    });

    it('calls again when nobody answers', () => {
        // (`waitFor` above has moved the timers a little.)
        vi.advanceTimersByTime(7000);
        expect(made).toHaveLength(1);
        expect(made[0].signalingState).toBe('have-local-offer');
        vi.advanceTimersByTime(1000);
        expect(made[0].signalingState).toBe('closed');
        vi.advanceTimersByTime(4000);
        expect(made).toHaveLength(2);
    });

    it('gives a call that was answered longer to connect', async () => {
        await note({ kind: 'answer', sdp: 'answer' });
        await vi.waitFor(() => expect(made[0].remoteDescription).toEqual({ type: 'answer', sdp: 'answer' }));
        vi.advanceTimersByTime(19_000);
        expect([made.length, made[0].signalingState]).toEqual([1, 'stable']);
        vi.advanceTimersByTime(6000);
        expect(made).toHaveLength(2);
    });

    it('leaves the certificate to a browser that cannot make one', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        FakePeerConnection.generateCertificate.mockRejectedValueOnce(new Error('NotSupportedError'));
        expect(await makeCertificates()).toEqual([]);
    });
});
