/**
 * Shares a song and joins rooms (#1597 P3): what the room panel shows and what
 * its buttons do. One per page, and not tied to a mounted component: switching
 * to the 3D view must not leave the room.
 *
 * What this has to get right is whose song is whose:
 *
 *   - a room is only ever filled by whoever shares a song. Somebody who joins
 *     keeps their own song on screen until the room's has arrived, and never
 *     adds theirs to it;
 *   - their own song stays in the autosave project, and comes back when they
 *     leave. The room's is kept in a project of its own (`room-<id>`);
 *   - for the one who shared it, the room's song *is* their song.
 */

import type { SavedSongData } from '@/types';
import { projectStore } from '@/services/ProjectStore';
import { collabRoomStore } from '@/stores/collabRoomStore';
import { transportMixStore } from '@/stores/transportMixStore';
import { songClock } from '@/midi/clock/songClock';
import { transportClockController } from '@/midi/clock/TransportClockController';
import { applySongToBoundStores } from '../appBindings';
import { liveProject } from '../liveProject';
import { startLiveProject } from '../liveProjectRuntime';
import { bindPeerCursors, peerColors } from '../peerCursors';
import { cleanPeerName } from '../providers/presenceCodec';
import type { CollabPresence } from '../providers/types';
import type { RoomSnapshot } from '../providers/webrtc';
import type { ConnectorHandlers, RoomConnector } from '../providers/webrtc/rtcConnector';
import type { RoomRole } from '../providers/webrtc/roomKeys';
import type { SessionProjectStore } from '../session';
import type { OpenRoom, RoomPass } from './openRoom';
import { readRoomConfig, type RoomConfig } from './roomConfig';
import { readName, readRejoin, roomLink, secretInHash, showRoomInAddress, writeName, writeRejoin } from './roomLink';
import { openErrorText } from './roomText';
import type { RoomTransport, RoomTransportSnapshot } from './roomTransport';

/** The app, as far as a room needs it. */
export interface RoomApp {
    /** Whether the audio engine runs, so that the room may start the transport. */
    canPlay(): boolean;
    setPlaying(playing: boolean): void;
    /** Put the song on screen into the autosave project, before the room's takes its place. */
    saveOwnSong(): Promise<void>;
    /** The song in the autosave project, or null. */
    readOwnSong(): Promise<SavedSongData | null>;
    loadSong(song: SavedSongData): Promise<void>;
    notify(message: string, type: 'success' | 'error' | 'info'): void;
}

export type RoomPhase =
    /** In no room. */
    | 'idle'
    /** The page was opened with a room link. Nothing is connected until JOIN. */
    | 'invited'
    | 'opening'
    | 'open'
    | 'leaving';

export interface RoomState {
    phase: RoomPhase;
    /** False: this build has no signalling server, so there are no rooms. */
    available: boolean;
    role: RoomRole | null;
    links: { editor: string | null; viewer: string } | null;
    /** In the room, but nobody has sent the song yet. */
    waitingForSong: boolean;
    /** This person shared the song. */
    ownSong: boolean;
    /** There is another song to go back to when leaving. */
    canGoBack: boolean;
    room: RoomSnapshot | null;
    /** Doc client id of this tab, and everyone's colour. */
    clientId: number | null;
    colors: ReadonlyMap<number, string>;
    transport: RoomTransportSnapshot | null;
    name: string;
    error: string | null;
}

export interface RoomControllerOptions {
    /** The code that connects, fetched on SHARE or JOIN. */
    load?: () => Promise<typeof import('./openRoom')>;
    config?: RoomConfig | null;
    store?: SessionProjectStore;
    /** Tests: channels without a network. */
    connect?: (handlers: ConnectorHandlers) => RoomConnector;
}

/** The room's song, once it is on screen. */
interface Shown {
    /** The song that was on screen before; null after a reload, when it is in the autosave project. */
    before: SavedSongData | null;
    releaseDoc: () => void;
    transport: RoomTransport;
}

interface Joined {
    pass: RoomPass;
    open: OpenRoom;
    ownSong: boolean;
    rejoined: boolean;
    showing: boolean;
    shown: Shown | null;
    release: (() => void)[];
}

const REFUSED_NOTICE_MS = 5000;
const STOP_TIMEOUT_MS = 1000;
const NO_COLORS: ReadonlyMap<number, string> = new Map();
const OUT: Omit<RoomState, 'phase' | 'available' | 'name'> = {
    role: null, links: null, waitingForSong: false, ownSong: false, canGoBack: false, room: null, clientId: null, colors: NO_COLORS, transport: null, error: null,
};

export class RoomController {
    private readonly load: () => Promise<typeof import('./openRoom')>;
    private readonly config: RoomConfig | null;
    private readonly options: RoomControllerOptions;
    private readonly listeners = new Set<() => void>();
    private state: RoomState;
    private app: RoomApp | null = null;
    private joined: Joined | null = null;
    /** Changes with every join and leave, so that a slow one can tell it is no longer wanted. */
    private turn = 0;
    private started = false;
    private playing = false;
    private onStopped: (() => void) | null = null;
    private pointer: CollabPresence | null = null;
    private refusedAt = -Infinity;

    constructor(options: RoomControllerOptions = {}) {
        this.options = options;
        this.load = options.load ?? (() => import('./openRoom'));
        this.config = options.config === undefined ? readRoomConfig() : options.config;
        this.state = { ...OUT, phase: 'idle', available: this.config !== null, name: cleanPeerName(readName()) };
    }

    // Arrows: passed bare to useSyncExternalStore.
    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    getSnapshot = (): RoomState => this.state;

    /** The room this tab is in (`debugHandle.ts`, tests). */
    get openRoom(): OpenRoom | null {
        return this.joined?.open ?? null;
    }

    /** The app is up, or what it can do has changed. The first call looks for a room link in the address. */
    start(app: RoomApp): void {
        this.app = app;
        // It may be able to play now.
        this.joined?.shown?.transport.catchUp();
        if (this.started) return;
        this.started = true;
        window.addEventListener('hashchange', () => this.readAddress());
        window.addEventListener('pagehide', (event) => {
            // So that the others see us go now, not when the connection times out.
            if (!event.persisted) this.joined?.open.provider.destroy();
        });
        this.readAddress();
    }

    /** The app's transport started or stopped. */
    appPlaying(playing: boolean): void {
        this.playing = playing;
        this.joined?.shown?.transport.appPlaying(playing);
        if (!playing) this.onStopped?.();
    }

    /** Make a room with the song on screen. */
    async share(): Promise<void> {
        if (this.state.phase !== 'idle') return;
        await this.enter(async (module) => module.newRoomSecret(), { ownSong: true, rejoined: false });
    }

    /** Join the room of the link this page was opened with. */
    async join(): Promise<void> {
        const secret = secretInHash(location.hash);
        if (this.state.phase !== 'invited' || !secret) return;
        await this.enter(() => Promise.resolve(secret), { ownSong: false, rejoined: false });
    }

    /** Leave the room, with its song (`keepSong`) or back to the one that was on screen before. */
    async leave(keepSong: boolean): Promise<void> {
        if (this.state.phase === 'leaving') return;
        const { joined } = this;
        const shown = joined?.shown;
        let own = shown?.before ?? null;
        const fromAutosave = shown !== null && shown !== undefined && !keepSong && !own;
        if (fromAutosave) {
            own = await this.app?.readOwnSong().catch(() => null) ?? null;
            if (this.joined !== joined) return;
            if (!own) {
                this.app?.notify('There is no saved song of yours to go back to. Leave with this one instead.', 'error');
                return;
            }
        }
        this.turn++;
        this.joined = null;
        writeRejoin(null);
        showRoomInAddress(null);
        if (!joined) {
            this.set({ ...OUT, phase: 'idle' });
            return;
        }
        this.set({ ...OUT, phase: 'leaving' });
        joined.release.forEach((off) => off());
        if (shown) {
            collabRoomStore.set((room) => room && { ...room, leaving: true });
            shown.transport.destroy();
            // The runtime must leave the doc before the session destroys it.
            shown.releaseDoc();
            if (!keepSong && own) {
                const song = own;
                this.app?.setPlaying(false);
                try {
                    if (fromAutosave) await this.app?.loadSong(song);
                    else liveProject.edit('load', () => applySongToBoundStores(song));
                } catch (err) {
                    console.warn('[collab] could not bring all of the own song back', err);
                    this.app?.notify('Some of your own song could not be loaded.', 'error');
                }
            }
            collabRoomStore.set(null);
        }
        await joined.open.session.close().catch((err: unknown) => console.warn('[collab] the room did not close cleanly', err));
        this.set({ phase: 'idle' });
        // A link opened in the meantime.
        this.readAddress();
    }

    /** Forget the room link in the address. */
    dismiss(): void {
        if (this.state.phase !== 'invited') return;
        showRoomInAddress(null);
        this.set({ ...OUT, phase: 'idle' });
    }

    setName(name: string): void {
        const clean = cleanPeerName(name);
        if (clean === this.state.name) return;
        writeName(clean);
        this.set({ name: clean });
        this.announce();
    }

    setFollow(follow: boolean): void {
        this.joined?.shown?.transport.setFollow(follow);
    }

    // ---- getting in ----

    private readAddress(): void {
        const secret = secretInHash(location.hash);
        if (this.state.phase === 'leaving') return;
        if (this.joined || this.state.phase === 'opening') {
            const { links } = this.state;
            const here = links?.editor ?? links?.viewer;
            if (!secret || !here || secret === secretInHash(new URL(here).hash)) return;
            showRoomInAddress(secretInHash(new URL(here).hash));
            this.app?.notify('You are in a room. Leave it before you open another link.', 'info');
            return;
        }
        if (secret === null) {
            if (this.state.phase === 'invited') this.set({ ...OUT, phase: 'idle' });
            return;
        }
        this.set({ ...OUT, phase: 'invited', role: secret.startsWith('v.') ? 'viewer' : 'editor' });
        const rejoin = readRejoin();
        // This tab was in a room when it was reloaded: no need to ask again, if this is the one.
        if (rejoin) {
            void this.enter(() => Promise.resolve(secret), { ownSong: rejoin.ownSong, rejoined: true }, rejoin.roomId);
        }
    }

    private async enter(
        secretFor: (module: typeof import('./openRoom')) => Promise<string>,
        how: { ownSong: boolean; rejoined: boolean },
        onlyRoom?: string,
    ): Promise<void> {
        const { config } = this;
        if (!config) return;
        const turn = ++this.turn;
        const from = this.state.phase;
        this.set({ phase: 'opening', error: null });
        try {
            const module = await this.load();
            const pass = await module.roomPass(await secretFor(module));
            if (turn !== this.turn) return;
            if (!pass) throw new Error('the link is not complete. Ask for it again.');
            if (onlyRoom !== undefined && pass.keys.roomId !== onlyRoom) {
                writeRejoin(null);
                this.set({ phase: 'invited' });
                return;
            }
            const open = await module.openRoom({
                pass,
                config,
                store: this.options.store ?? projectStore,
                seed: how.ownSong && !how.rejoined ? startLiveProject().readSong() : undefined,
                connect: this.options.connect,
            });
            if (turn !== this.turn) {
                await open.session.close();
                return;
            }
            this.begin(module, { pass, open, ...how, showing: false, shown: null, release: [] });
        } catch (err) {
            if (turn !== this.turn) return;
            console.warn('[collab] could not open the room', err);
            this.set({ ...OUT, phase: from === 'opening' ? 'idle' : from, role: this.state.role, error: openErrorText(err) });
        }
    }

    private begin(module: typeof import('./openRoom'), joined: Joined): void {
        this.joined = joined;
        const { pass, open: { session, provider }, ownSong } = joined;
        const secret = pass.editorSecret ?? pass.viewerSecret;
        showRoomInAddress(secret);
        writeRejoin({ roomId: pass.keys.roomId, ownSong });
        this.set({
            phase: 'open',
            role: provider.role,
            ownSong,
            links: { editor: pass.editorSecret && roomLink(pass.editorSecret), viewer: roomLink(pass.viewerSecret) },
            clientId: session.doc.clientID,
            waitingForSong: true,
        });
        const onChange = () => {
            this.readProvider();
            void this.show(module, joined);
        };
        session.doc.on('update', onChange);
        joined.release.push(
            () => session.doc.off('update', onChange),
            provider.subscribe(onChange),
            bindPeerCursors({
                setPresence: (presence) => {
                    this.pointer = presence;
                    this.announce();
                },
                presence: () => provider.presence(),
                subscribe: (listener) => provider.subscribe(listener),
            }, { colorOf: (clientId) => this.state.colors.get(clientId) ?? 'white' }),
        );
        this.announce();
        onChange();
    }

    /** Tell the room who and where this person is. */
    private announce(): void {
        const { name } = this.state;
        this.joined?.open.provider.setPresence({ cursor: null, ...this.pointer, ...(name && { name }) });
    }

    private readProvider(): void {
        const { joined, state } = this;
        if (!joined) return;
        const room = joined.open.provider.getSnapshot();
        // A new object with every move of somebody's pointer; the panel shows none of that.
        if (state.room && (Object.keys(room) as (keyof RoomSnapshot)[]).every((key) => room[key] === state.room?.[key])) return;
        const colors = room.peers === state.room?.peers
            ? state.colors
            : peerColors([joined.open.session.doc.clientID, ...room.peers.map((peer) => peer.clientId)]);
        this.set({ room, colors });
    }

    // ---- the song ----

    /** Put the room's song on screen, once it is there. */
    private async show(module: typeof import('./openRoom'), joined: Joined): Promise<void> {
        const { pass, open: { session, provider }, ownSong, rejoined } = joined;
        if (joined.showing || module.isEmptySong(session.doc)) return;
        joined.showing = true;
        const { turn } = this;
        if (!ownSong) {
            if (!rejoined) await this.app?.saveOwnSong().catch((err: unknown) => console.warn('[collab] could not save the own song', err));
            // Whatever plays here is not the room's.
            await this.stopPlaying();
            if (turn !== this.turn) return;
        }
        const runtime = startLiveProject();
        const before = rejoined ? null : runtime.readSong();
        collabRoomStore.set({ projectId: pass.projectId, ownSong });
        const releaseDoc = runtime.adopt(session.doc, {
            fits: module.fitsSongField,
            readOnly: provider.role === 'viewer' ? { onRefused: () => this.onRefused() } : undefined,
        });
        const transport = new module.RoomTransport({
            doc: session.doc,
            provider,
            clock: transportClockController,
            song: { read: transportMixStore.getSnapshot, subscribe: transportMixStore.subscribe, played: songClock.song },
            setPlaying: (playing) => this.app?.setPlaying(playing),
            canPlay: () => this.app?.canPlay() ?? false,
            playing: this.playing,
        });
        joined.shown = { before, releaseDoc, transport };
        const onTransport = () => this.set({ transport: transport.getSnapshot() });
        joined.release.push(transport.subscribe(onTransport));
        // The one who shared it has nothing else after a reload: the autosave is the room's song.
        this.set({ waitingForSong: false, canGoBack: before !== null || !ownSong, transport: transport.getSnapshot() });
    }

    private async stopPlaying(): Promise<void> {
        const { app } = this;
        if (!this.playing || !app) return;
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, STOP_TIMEOUT_MS);
            this.onStopped = () => {
                clearTimeout(timer);
                resolve();
            };
            app.setPlaying(false);
        });
        this.onStopped = null;
    }

    private onRefused(): void {
        const now = performance.now();
        if (now - this.refusedAt < REFUSED_NOTICE_MS) return;
        this.refusedAt = now;
        this.app?.notify('You are viewing. Ask for the editor link to change the song.', 'info');
    }

    private set(change: Partial<RoomState>): void {
        this.state = { ...this.state, ...change };
        for (const listener of [...this.listeners]) listener();
    }
}

let controller: RoomController | null = null;

/** The page's room controller. */
export function roomController(): RoomController {
    controller ??= new RoomController();
    return controller;
}
