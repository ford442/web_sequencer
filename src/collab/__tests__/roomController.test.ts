/**
 * One app (the page's real stores, runtime and undo) in a room with people who
 * are only a doc and a provider, over an in-memory hub. What is checked is
 * mostly whose song ends up where.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { SavedSongData } from '@/types';
import { ProjectStore } from '@/services/ProjectStore';
import { autosaveProjectId, collabRoomStore } from '@/stores/collabRoomStore';
import { transportMixStore } from '@/stores/transportMixStore';
import { applySongToBoundStores } from '../appBindings';
import { readSongFromDoc, writeSongToDoc } from '../codec';
import { liveProject } from '../liveProject';
import { startLiveProject, stopLiveProject } from '../liveProjectRuntime';
import { createWebrtcProvider, type WebrtcProvider } from '../providers/webrtc';
import { roomPass } from '../room/openRoom';
import { RoomController, type RoomApp } from '../room/roomController';
import { secretInHash } from '../room/roomLink';
import { memoryBackend } from './memoryBackend';
import { createRoomHub, type RoomHub } from './roomHub';

const CONFIG = { signalUrl: 'ws://unused', iceServers: [] };

let hub: RoomHub;
let store: ProjectStore;
let controllers: RoomController[] = [];
let others: WebrtcProvider[] = [];
let autosaved: SavedSongData | null;
let app: { [K in keyof RoomApp]: ReturnType<typeof vi.fn<RoomApp[K]>> };

const tempo = () => transportMixStore.getSnapshot().tempo;
const secretOf = (link: string) => secretInHash(new URL(link).hash)!;

function open(): RoomController {
    const controller = new RoomController({ config: CONFIG, store, connect: hub.connect });
    controllers.push(controller);
    app.setPlaying.mockImplementation((playing) => controller.appPlaying(playing));
    controller.start(app);
    return controller;
}

/** Somebody else, with a link. */
async function other(link: string, song?: Partial<SavedSongData>) {
    const pass = (await roomPass(secretOf(link)))!;
    const doc = new Y.Doc();
    if (song) writeSongToDoc(doc, song as SavedSongData);
    const provider = createWebrtcProvider(doc, { keys: pass.keys, connect: hub.connect });
    others.push(provider);
    return { doc, provider, edit: (change: Partial<SavedSongData>) => writeSongToDoc(doc, { ...readSongFromDoc(doc), ...change }) };
}

/** A link to a room none of these tests' controllers made. */
async function strangersRoom(role: 'editor' | 'viewer') {
    const { newRoomSecret } = await import('../room/openRoom');
    const pass = (await roomPass(await newRoomSecret()))!;
    const base = 'https://daw.example/?collab=webrtc#room=';
    return { editorLink: base + pass.editorSecret, link: base + (role === 'viewer' ? pass.viewerSecret : pass.editorSecret) };
}

const phase = (c: RoomController, expected: string) => vi.waitFor(() => expect(c.getSnapshot().phase).toBe(expected));

beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    hub = createRoomHub();
    store = new ProjectStore(memoryBackend());
    autosaved = null;
    app = {
        canPlay: vi.fn(() => true),
        setPlaying: vi.fn(),
        saveOwnSong: vi.fn(() => {
            autosaved = liveProject.readSong();
            return Promise.resolve();
        }),
        readOwnSong: vi.fn(() => Promise.resolve(autosaved)),
        loadSong: vi.fn((song: SavedSongData) => {
            applySongToBoundStores(song);
            return Promise.resolve();
        }),
        notify: vi.fn(),
    };
    startLiveProject();
    transportMixStore.setTempo(101);
});

afterEach(async () => {
    for (const provider of others) provider.destroy();
    for (const controller of controllers) await controller.leave(true);
    controllers = [];
    others = [];
    stopLiveProject();
    transportMixStore.reset();
    collabRoomStore.set(null);
    history.replaceState(null, '', '/');
    sessionStorage.clear();
    localStorage.clear();
    vi.restoreAllMocks();
});

describe('sharing', () => {
    it('gives the room this song, and two links to it', async () => {
        const c = open();
        await c.share();
        const { links, role, waitingForSong, ownSong, canGoBack } = c.getSnapshot();
        expect({ role, waitingForSong, ownSong, canGoBack }).toEqual({ role: 'editor', waitingForSong: false, ownSong: true, canGoBack: true });
        expect(links!.editor).toMatch(/\?collab=webrtc#room=e\./);
        expect(links!.viewer).toMatch(/\?collab=webrtc#room=v\./);
        expect(location.hash).toBe(new URL(links!.editor!).hash);
        // It is still this person's song.
        expect(autosaveProjectId()).toBe('autosave');

        const b = await other(links!.editor!);
        await vi.waitFor(() => expect(readSongFromDoc(b.doc).tempo).toBe(101));
        transportMixStore.setTempo(102);
        await vi.waitFor(() => expect(readSongFromDoc(b.doc).tempo).toBe(102));
        b.edit({ tempo: 103 });
        await vi.waitFor(() => expect(tempo()).toBe(103));
        // Undo takes back what was done here, not what the other did.
        expect(liveProject.getSnapshot().entries.map((e) => e.label)).toEqual(['Tempo 101 → 102']);
        expect(c.getSnapshot().room!.peers).toEqual([{ clientId: b.doc.clientID, role: 'editor', name: null }]);
        expect(new Set(c.getSnapshot().colors.values()).size).toBe(2);
    });

    it('leaving keeps the song, or goes back to the one that was shared', async () => {
        for (const keep of [true, false]) {
            transportMixStore.setTempo(110);
            const c = open();
            await c.share();
            transportMixStore.setTempo(140);
            await c.leave(keep);
            expect(tempo()).toBe(keep ? 140 : 110);
            expect(c.getSnapshot()).toMatchObject({ phase: 'idle', links: null, room: null });
            expect(location.hash).toBe('');
            expect(collabRoomStore.getSnapshot()).toBeNull();
        }
    });

    it('refuses what does not fit, and keeps going', async () => {
        const c = open();
        await c.share();
        const b = await other(c.getSnapshot().links!.editor!);
        await vi.waitFor(() => expect(readSongFromDoc(b.doc).tempo).toBe(101));
        b.edit({ tempo: 'fast' as unknown as number });
        b.edit({ swing: 60 });
        await vi.waitFor(() => expect(transportMixStore.getSnapshot().swing).toBe(60));
        expect(tempo()).toBe(101);
        expect(c.getSnapshot().phase).toBe('open');
    });

    it('sends the name, and what this person is on', async () => {
        const c = open();
        c.setName('  Ann\u202e ');
        await c.share();
        const b = await other(c.getSnapshot().links!.viewer);
        // The name does not wait for the pointer to be on something.
        await vi.waitFor(() => expect(b.provider.getSnapshot().peers[0]?.name).toBe('Ann'));
        document.body.innerHTML = '<div role="slider" tabindex="0" aria-label="Cutoff"></div>';
        document.querySelector<HTMLElement>('div')!.focus();
        await vi.waitFor(() => expect([...b.provider.presence().values()]).toEqual([{ cursor: null, name: 'Ann', control: 'knob:/Cutoff' }]));
        c.setName('Bo');
        await vi.waitFor(() => expect(b.provider.getSnapshot().peers[0].name).toBe('Bo'));
        expect(localStorage.getItem('hyphon:collab:name')).toBe('Bo');
        document.body.innerHTML = '';
    });

    it('says why it did not work', async () => {
        const controller = new RoomController({
            config: CONFIG, store, connect: hub.connect, load: () => Promise.reject(new Error('offline')),
        });
        controllers.push(controller);
        controller.start(app);
        await controller.share();
        expect(controller.getSnapshot()).toMatchObject({ phase: 'idle', links: null });
        expect(controller.getSnapshot().error).toBeTruthy();
        expect(tempo()).toBe(101);
    });

    it('is not offered by a build without a signalling server', async () => {
        const controller = new RoomController({ config: null, store });
        controllers.push(controller);
        controller.start(app);
        await controller.share();
        expect(controller.getSnapshot()).toMatchObject({ phase: 'idle', available: false });
    });
});

describe('joining', () => {
    it('connects to nobody before JOIN', async () => {
        const { link } = await strangersRoom('editor');
        history.replaceState(null, '', new URL(link).hash);
        const connect = vi.spyOn(hub, 'connect');
        const c = open();
        expect(c.getSnapshot()).toMatchObject({ phase: 'invited', role: 'editor' });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(connect).not.toHaveBeenCalled();
        c.dismiss();
        expect(c.getSnapshot().phase).toBe('idle');
        expect(location.hash).toBe('');
    });

    it('shows the room its song when it comes, and gives the own one back', async () => {
        const { link, editorLink } = await strangersRoom('editor');
        history.replaceState(null, '', new URL(link).hash);
        const c = open();
        c.appPlaying(true);
        await c.join();
        await phase(c, 'open');
        // Nobody is there: the own song stays, and is not given to the room.
        expect(c.getSnapshot().waitingForSong).toBe(true);
        transportMixStore.setTempo(99);
        expect(readSongFromDoc(c.openRoom!.session.doc)).not.toHaveProperty('tempo');
        expect(autosaveProjectId()).toBe('autosave');
        expect(app.setPlaying).not.toHaveBeenCalled();

        const host = await other(editorLink, { tempo: 150, swing: 55 });
        await vi.waitFor(() => expect(c.getSnapshot().waitingForSong).toBe(false));
        expect(tempo()).toBe(150);
        // The own song was put away first, and what played was stopped.
        expect(autosaved!.tempo).toBe(99);
        expect(app.setPlaying).toHaveBeenCalledWith(false);
        expect(autosaveProjectId()).toMatch(/^room-/);
        // Only what the room's song says went into it, nothing of the own one.
        expect(Object.keys(readSongFromDoc(host.doc)).sort()).toEqual(['swing', 'tempo']);

        transportMixStore.setTempo(151);
        await vi.waitFor(() => expect(readSongFromDoc(host.doc).tempo).toBe(151));
        await c.leave(false);
        expect(tempo()).toBe(99);
        expect(autosaveProjectId()).toBe('autosave');
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(readSongFromDoc(host.doc).tempo).toBe(151);
    });

    it('a viewer sees every edit and can make none', async () => {
        const { link, editorLink } = await strangersRoom('viewer');
        const host = await other(editorLink, { tempo: 150 });
        history.replaceState(null, '', new URL(link).hash);
        const c = open();
        await c.join();
        await vi.waitFor(() => expect(tempo()).toBe(150));
        expect(c.getSnapshot()).toMatchObject({ role: 'viewer', links: { editor: null } });
        transportMixStore.setTempo(90);
        await vi.waitFor(() => expect(tempo()).toBe(150));
        transportMixStore.setTempo(91);
        await vi.waitFor(() => expect(tempo()).toBe(150));
        expect(app.notify).toHaveBeenCalledTimes(1);
        host.edit({ tempo: 152 });
        await vi.waitFor(() => expect(tempo()).toBe(152));
        expect(host.provider.getSnapshot()).toMatchObject({ drops: [], peers: [{ role: 'viewer' }] });
    });

    it('a link that is not whole says so', async () => {
        history.replaceState(null, '', '#room=e.abc');
        const c = open();
        vi.stubGlobal('RTCPeerConnection', class {});
        await c.join();
        vi.unstubAllGlobals();
        expect(c.getSnapshot()).toMatchObject({ phase: 'invited' });
        expect(c.getSnapshot().error).toMatch(/link is not complete/);
    });

    it('comes back to the room after a reload without asking, but not to another one', async () => {
        const { link, editorLink } = await strangersRoom('editor');
        await other(editorLink, { tempo: 150 });
        history.replaceState(null, '', new URL(link).hash);
        const before = open();
        await before.join();
        await vi.waitFor(() => expect(tempo()).toBe(150));
        const rejoin = sessionStorage.getItem('hyphon:collab:room')!;
        await before.leave(false);
        expect(sessionStorage.getItem('hyphon:collab:room')).toBeNull();

        // The page as it is after a reload.
        app.saveOwnSong.mockClear();
        sessionStorage.setItem('hyphon:collab:room', rejoin);
        transportMixStore.setTempo(120);
        history.replaceState(null, '', new URL(link).hash);
        const after = open();
        await vi.waitFor(() => expect(tempo()).toBe(150));
        // The default song of a fresh page is nobody's: it must not replace the autosave.
        expect(app.saveOwnSong).not.toHaveBeenCalled();
        expect(after.getSnapshot().canGoBack).toBe(true);
        await after.leave(false);
        expect(app.loadSong).toHaveBeenCalledTimes(1);
        expect(tempo()).toBe(101);

        sessionStorage.setItem('hyphon:collab:room', rejoin);
        history.replaceState(null, '', new URL((await strangersRoom('editor')).link).hash);
        const elsewhere = open();
        await phase(elsewhere, 'invited');
        expect(sessionStorage.getItem('hyphon:collab:room')).toBeNull();
    });

    it('stays when there is no own song to go back to', async () => {
        const { link, editorLink } = await strangersRoom('editor');
        await other(editorLink, { tempo: 150 });
        history.replaceState(null, '', new URL(link).hash);
        sessionStorage.setItem('hyphon:collab:room', JSON.stringify({ roomId: (await roomPass(secretOf(link)))!.keys.roomId, ownSong: false }));
        const c = open();
        await vi.waitFor(() => expect(tempo()).toBe(150));
        await c.leave(false);
        expect(c.getSnapshot().phase).toBe('open');
        expect(app.notify).toHaveBeenCalledWith(expect.stringContaining('no saved song'), 'error');
        await c.leave(true);
        expect(tempo()).toBe(150);
    });

    it('another link opened while in a room waits', async () => {
        const c = open();
        await c.share();
        const here = location.hash;
        history.replaceState(null, '', new URL((await strangersRoom('editor')).link).hash);
        window.dispatchEvent(new Event('hashchange'));
        expect(location.hash).toBe(here);
        expect(app.notify).toHaveBeenCalledWith(expect.stringContaining('Leave it'), 'info');
        expect(c.getSnapshot().phase).toBe('open');
    });

    it('leaving while the room opens leaves nothing behind', async () => {
        const c = open();
        const sharing = c.share();
        await c.leave(true);
        await sharing;
        expect(c.getSnapshot()).toMatchObject({ phase: 'idle', links: null });
        expect(c.openRoom).toBeNull();
        expect(location.hash).toBe('');
    });
});
