/**
 * The SHARE button and the room panel behind it (#1597 P3): make a room or join
 * one, copy its links, see who is in it, and leave. What the buttons do is in
 * `roomController.ts`.
 */

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useAppStateSlice } from '@/contexts/AppStateContext';
import { AUTOSAVE_PROJECT_ID, projectStore } from '@/services/ProjectStore';
import { exposeCollabSession } from '../debugHandle';
import { MAX_NAME_LENGTH } from '../providers/presenceCodec';
import { roomController, type RoomController, type RoomState } from './roomController';
import { connectionText, dropText } from './roomText';

const BUTTON = 'min-h-6 px-2 py-1 text-[10px] font-mono font-bold border rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 disabled:opacity-40';
const PLAIN = `${BUTTON} bg-zinc-800 border-zinc-600 text-gray-300 hover:bg-zinc-700`;
const PRIMARY = `${BUTTON} bg-cyan-900 border-cyan-600 text-cyan-100 hover:bg-cyan-800`;
const NOTE = 'text-[10px] leading-snug text-gray-400';

const APP_KEYS = [
    'isPlaying', 'isInitialized', 'pendingRestore', 'setTransportPlaying', 'getSongData', 'loadCloudData', 'showToast',
] as const;

/** Connects `controller` to the app, and returns what it shows. */
function useRoom(controller: RoomController): RoomState {
    const {
        isPlaying, isInitialized, pendingRestore, setTransportPlaying, getSongData, loadCloudData, showToast,
    } = useAppStateSlice(APP_KEYS);

    useEffect(() => {
        controller.start({
            canPlay: () => isInitialized,
            setPlaying: setTransportPlaying,
            saveOwnSong: async () => {
                // Before that it is not this person's song yet: the autosave holds one they have not been asked about.
                if (!isInitialized || pendingRestore) return;
                const { ok, error } = await projectStore.saveProject(AUTOSAVE_PROJECT_ID, await getSongData());
                if (!ok) throw new Error(error);
            },
            readOwnSong: () => projectStore.loadProject(AUTOSAVE_PROJECT_ID),
            loadSong: (song) => loadCloudData(song, 'song'),
            notify: showToast,
        });
    }, [controller, isInitialized, pendingRestore, setTransportPlaying, getSongData, loadCloudData, showToast]);

    useEffect(() => controller.appPlaying(isPlaying), [controller, isPlaying]);

    const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    const isOpen = state.phase === 'open';
    useEffect(() => {
        const room = isOpen ? controller.openRoom : null;
        return room ? exposeCollabSession('webrtc', room.session) : undefined;
    }, [controller, isOpen]);
    return state;
}

function IpNotice() {
    return (
        <p className={NOTE}>
            People in a room connect to each other directly, so <strong className="text-gray-200">they can see your IP address</strong>.
            The servers that help you find each other see it too, but not the song.
        </p>
    );
}

function NameField({ controller, name }: { controller: RoomController; name: string }) {
    const [draft, setDraft] = useState(name);
    return (
        <label className="flex items-center gap-2 text-[10px] font-mono text-gray-400">
            YOUR NAME
            <input
                type="text"
                value={draft}
                maxLength={MAX_NAME_LENGTH}
                placeholder="Guest"
                autoComplete="off"
                onChange={(event) => setDraft(event.target.value)}
                onBlur={() => controller.setName(draft)}
                onKeyDown={(event) => {
                    if (event.key === 'Enter') controller.setName(draft);
                }}
                className="flex-1 min-w-0 px-2 py-1 text-[11px] text-gray-200 bg-black/40 border border-zinc-700 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
            />
        </label>
    );
}

function CopyLink({ label, link, className }: { label: string; link: string; className: string }) {
    const [result, setResult] = useState<'copied' | 'failed' | null>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    useEffect(() => () => clearTimeout(timer.current), []);
    const copy = async () => {
        clearTimeout(timer.current);
        try {
            await navigator.clipboard.writeText(link);
            setResult('copied');
            timer.current = setTimeout(() => setResult(null), 2000);
        } catch {
            setResult('failed');
        }
    };
    return (
        <div className="flex-1">
            <button type="button" className={`${className} w-full`} onClick={() => void copy()}>
                {result === 'copied' ? 'COPIED' : label}
            </button>
            {result === 'failed' && (
                <input
                    type="text"
                    readOnly
                    value={link}
                    aria-label={`${label}: the link, to copy by hand`}
                    onFocus={(event) => event.target.select()}
                    className="mt-1 w-full px-1 py-0.5 text-[10px] text-gray-300 bg-black/40 border border-zinc-700 rounded"
                />
            )}
        </div>
    );
}

function Person({ color, name, note }: { color: string; name: string; note: string | null }) {
    return (
        <li className="flex items-center gap-2 px-1 py-0.5 text-[11px] font-mono text-gray-200">
            <span className="w-2.5 h-2.5 shrink-0 rounded-full" style={{ backgroundColor: color }} aria-hidden="true" />
            <span className="flex-1 truncate">{name}</span>
            {note && <span className="px-1 rounded bg-zinc-700 text-[9px] uppercase text-gray-300">{note}</span>}
        </li>
    );
}

function People({ state }: { state: RoomState }) {
    const { room, colors, clientId, name, role } = state;
    const color = (id: number | null) => (id === null ? undefined : colors.get(id)) ?? '#9ca3af';
    return (
        <ul aria-label="People in the room" data-testid="room-peers">
            <Person color={color(clientId)} name={`${name || 'Guest'} (you)`} note={role === 'viewer' ? 'viewing' : null} />
            {room?.peers.map((peer) => (
                <Person key={peer.clientId} color={color(peer.clientId)} name={peer.name ?? 'Guest'} note={peer.role === 'viewer' ? 'viewing' : null} />
            ))}
        </ul>
    );
}

function InRoom({ controller, state }: { controller: RoomController; state: RoomState }) {
    const { links, room, transport, ownSong } = state;
    const lines = [
        ...(state.waitingForSong ? ['Waiting for somebody who has the song…'] : []),
        ...(room ? connectionText(room) : []),
    ];
    return (
        <>
            <NameField controller={controller} name={state.name} />
            <People state={state} />
            <div role="status" className="space-y-1 text-[10px] leading-snug text-amber-200">
                {lines.map((line) => <p key={line}>{line}</p>)}
                {room?.drops.map((drop) => <p key={`${drop.at} ${drop.reason}`}>{dropText(drop.reason, drop.name)}</p>)}
            </div>
            {transport && (
                <label className="flex items-center gap-2 text-[11px] text-gray-300">
                    <input
                        type="checkbox"
                        checked={transport.follow}
                        onChange={(event) => controller.setFollow(event.target.checked)}
                        className="accent-cyan-500"
                    />
                    <span className="flex-1">Play and stop together</span>
                    {transport.roomPlaying && <span className="px-1 rounded bg-green-900 text-[9px] uppercase text-green-200">playing</span>}
                </label>
            )}
            {links && (
                <div className="space-y-1">
                    <div className="flex gap-2">
                        {links.editor && <CopyLink label="COPY LINK TO EDIT" link={links.editor} className={PRIMARY} />}
                        <CopyLink label="COPY LINK TO VIEW" link={links.viewer} className={PLAIN} />
                    </div>
                    <p className={NOTE}>The link is the key: whoever has it gets in.</p>
                </div>
            )}
            <div className="flex gap-2 pt-2 border-t border-zinc-800">
                <button type="button" className={`${PLAIN} flex-1`} onClick={() => void controller.leave(true)}>
                    {state.canGoBack ? 'LEAVE, KEEP THIS SONG' : 'LEAVE'}
                </button>
                {state.canGoBack && (
                    <button type="button" className={`${PLAIN} flex-1`} onClick={() => void controller.leave(false)}>
                        {ownSong ? 'LEAVE, BACK TO BEFORE' : 'LEAVE, BACK TO MY SONG'}
                    </button>
                )}
            </div>
        </>
    );
}

function Invited({ controller, state }: { controller: RoomController; state: RoomState }) {
    return (
        <>
            <p className="text-[11px] leading-snug text-gray-200">
                {state.role === 'viewer'
                    ? 'This link lets you watch and listen to a song somebody shares.'
                    : 'This link lets you work on a song together with whoever shares it.'}
                {' '}Your own song is kept, and comes back when you leave.
            </p>
            <NameField controller={controller} name={state.name} />
            <IpNotice />
            <div className="flex gap-2">
                <button type="button" className={`${PRIMARY} flex-1`} onClick={() => void controller.join()} disabled={!state.available}>JOIN</button>
                <button type="button" className={PLAIN} onClick={() => controller.dismiss()}>NOT NOW</button>
            </div>
        </>
    );
}

function NotShared({ controller, state }: { controller: RoomController; state: RoomState }) {
    return (
        <>
            <p className="text-[11px] leading-snug text-gray-200">
                Work on this song with up to 7 others. You get a link to edit and a link to view. Sampler sounds and
                recorded audio stay on this machine.
            </p>
            <NameField controller={controller} name={state.name} />
            <IpNotice />
            <button type="button" className={`${PRIMARY} w-full`} onClick={() => void controller.share()} disabled={!state.available}>
                SHARE THIS SONG
            </button>
        </>
    );
}

function body(controller: RoomController, state: RoomState): ReactNode {
    switch (state.phase) {
        case 'idle':
            return <NotShared controller={controller} state={state} />;
        case 'invited':
            return <Invited controller={controller} state={state} />;
        case 'opening':
            return (
                <div className="flex items-center gap-2">
                    <p className="flex-1 text-[11px] text-gray-300" role="status">Opening the room…</p>
                    <button type="button" className={PLAIN} onClick={() => void controller.leave(true)}>CANCEL</button>
                </div>
            );
        case 'open':
            return <InRoom controller={controller} state={state} />;
        case 'leaving':
            return <p className="text-[11px] text-gray-300" role="status">Leaving…</p>;
    }
}

export default function RoomPanel({ controller = roomController() }: { controller?: RoomController }) {
    const state = useRoom(controller);
    const [isOpen, setIsOpen] = useState(false);
    // A room link, or something that went wrong, is worth a look; so it opens by itself, once.
    const calling = state.phase === 'invited' || state.error !== null;
    const [wasCalling, setWasCalling] = useState(false);
    if (calling !== wasCalling) {
        setWasCalling(calling);
        if (calling) setIsOpen(true);
    }

    const people = state.phase === 'open' ? 1 + (state.room?.peers.length ?? 0) : 0;
    return (
        <div
            data-testid="room-panel"
            className="fixed left-4 bottom-[calc(var(--hyphon-bottom-bar-h,2.5rem)+0.5rem)] z-[60] flex flex-col-reverse items-start gap-2"
            onKeyDown={(event) => {
                if (event.key === 'Escape') setIsOpen(false);
            }}
        >
            <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setIsOpen(!isOpen)}
                className={`${people > 0 ? PRIMARY : PLAIN} px-3 shadow-lg`}
            >
                {people > 0 ? `ROOM · ${people}` : 'SHARE'}
            </button>
            {isOpen && (
                <section
                    aria-label="Room"
                    className="w-80 max-w-[calc(100vw-2rem)] max-h-[60vh] overflow-y-auto p-3 space-y-3 bg-[#111418] border border-zinc-700 rounded-lg shadow-2xl"
                >
                    <div className="flex items-center">
                        <h2 className="flex-1 text-xs font-bold tracking-wider text-gray-200">{people > 0 ? 'ROOM' : 'SHARE'}</h2>
                        <button type="button" className={PLAIN} onClick={() => setIsOpen(false)} aria-label="Close the room panel">×</button>
                    </div>
                    {!state.available && (
                        <p className={NOTE}>This copy of the app has no signalling server set up, so it cannot open rooms.</p>
                    )}
                    {state.error && <p role="alert" className="text-[11px] leading-snug text-red-300">{state.error}</p>}
                    {body(controller, state)}
                </section>
            )}
        </div>
    );
}
