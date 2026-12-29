/**
 * The SET panel (#1818): keep songs, put them in order, trim them to bars, choose
 * how one goes over into the next, and see how long it all takes. It only ever
 * reads the open song: keeping it writes a copy into a project of its own.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStateSlice } from '@/contexts/AppStateContext';
import { AUTOSAVE_PROJECT_ID, projectStore, type ProjectMeta } from '@/services/ProjectStore';
import {
    addSong, editTransition, EMPTY_SET, layoutSet, moveSong, removeSong, TRANSITION_STYLES, trimSong,
    type PlacedSong, type PlacedTransition, type SetSong, type SetTransition, type SongInfo, type SongSet,
    type TransitionStyle,
} from './setModel';
import { songInfo } from './songInfo';
import { setStore } from './setStore';

const FOCUS = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500';
const BUTTON = `min-h-6 px-2 text-[10px] font-mono font-bold border rounded bg-zinc-800 border-zinc-600 text-gray-300 hover:bg-zinc-700 disabled:opacity-40 aria-disabled:opacity-40 ${FOCUS}`;
const FIELD = `h-6 px-1 text-[10px] font-mono border rounded bg-zinc-900 border-zinc-600 text-gray-200 ${FOCUS}`;
const NOTE = 'text-[10px] leading-snug text-gray-400';

const APP_KEYS = ['getSongData', 'isInitialized', 'pendingRestore', 'showToast'] as const;
const STYLE_LABEL: Record<TransitionStyle, string> = { cut: 'Cut', fade: 'Fade', bassSwap: 'Bass swap' };
const TRANSITION_BARS = [1, 2, 4, 8, 16, 32, 64];

/** Projects this panel made. Only these can be deleted here: the others belong to a room. */
const KEPT_PREFIX = 'song-';

interface LibrarySong {
    id: string;
    name: string;
    kept: boolean;
    info: SongInfo;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

function formatTime(seconds: number): string {
    const s = Math.round(seconds);
    const mmss = `${Math.floor((s % 3600) / 60)}:${String(s % 60).padStart(2, '0')}`;
    return s < 3600 ? mmss : `${Math.floor(s / 3600)}:${mmss.padStart(5, '0')}`;
}

/** Every saved song but the autosave: that one becomes another song as soon as one is opened. */
async function readLibrary(): Promise<LibrarySong[]> {
    const metas = (await projectStore.listProjects()).filter(({ id }) => id !== AUTOSAVE_PROJECT_ID);
    const songs = await Promise.all(metas.map(async ({ id, name, updatedAt }: ProjectMeta): Promise<LibrarySong | null> => {
        const song = await projectStore.loadProjectSnapshot(id);
        return song && {
            id,
            name: name ?? `Shared song, ${dateFormat.format(updatedAt)}`,
            kept: id.startsWith(KEPT_PREFIX),
            info: songInfo(song),
        };
    }));
    return songs.filter((song) => song !== null);
}

function nextSongName(library: readonly LibrarySong[]): string {
    const taken = new Set(library.map(({ name }) => name));
    let n = 1;
    while (taken.has(`Song ${n}`)) n++;
    return `Song ${n}`;
}

/** A bar number, taken over on Enter or when the field is left, so typing "12" does not pass through "1". */
function BarField({ label, value, max, onCommit }: { label: string; value: number; max: number; onCommit: (value: number) => number }) {
    const commit = (input: HTMLInputElement) => {
        const typed = input.valueAsNumber;
        input.value = String(Number.isFinite(typed) && typed !== value ? onCommit(typed) : value);
    };
    return (
        <input
            key={value}
            type="number"
            min={1}
            max={max}
            defaultValue={value}
            aria-label={label}
            onBlur={(event) => commit(event.currentTarget)}
            onKeyDown={(event) => { if (event.key === 'Enter') commit(event.currentTarget); }}
            className={`${FIELD} w-12`}
        />
    );
}

interface SongRowProps {
    song: SetSong;
    position: number;
    count: number;
    info: SongInfo | null;
    placed: PlacedSong | null;
    onMove: (by: -1 | 1) => void;
    onRemove: () => void;
    /** Returns the trim as it was taken over. */
    onTrim: (fromBar: number, toBar: number) => SetSong;
}

function SongRow({ song, position, count, info, placed, onMove, onRemove, onTrim }: SongRowProps) {
    const name = song.name || 'Unnamed song';
    // Not `disabled`: the button that moved a song to the end keeps the focus.
    const move = (by: -1 | 1, label: string, text: string) => (
        <button type="button" className={BUTTON} aria-label={`Move ${name} ${label}`}
            aria-disabled={position + by < 0 || position + by >= count} onClick={() => onMove(by)}>{text}</button>
    );
    return (
        <div className="px-2 py-1 rounded bg-zinc-800/60">
            <div className="flex items-center gap-1">
                <span className="flex-1 truncate text-[11px] font-mono text-gray-200">{position + 1}. {name}</span>
                {placed && <span className="text-[10px] font-mono text-cyan-300" title="Starts at">{formatTime(placed.start)}</span>}
                {move(-1, 'up', '↑')}
                {move(1, 'down', '↓')}
                <button type="button" className={BUTTON} aria-label={`Remove ${name} from the set`} onClick={onRemove}>×</button>
            </div>
            {info && placed ? (
                <div className={`flex items-center gap-1 ${NOTE}`}>
                    Bars
                    <BarField label={`First bar of ${name}`} value={placed.fromBar + 1} max={info.bars}
                        onCommit={(bar) => onTrim(bar - 1, placed.toBar).fromBar + 1} />
                    to
                    <BarField label={`Last bar of ${name}`} value={placed.toBar} max={info.bars}
                        onCommit={(bar) => onTrim(placed.fromBar, bar).toBar} />
                    of {info.bars}, {info.tempoChanges ? 'from ' : ''}{Math.round(info.tempo * 10) / 10} BPM
                </div>
            ) : (
                <p className="text-[10px] text-amber-300">Missing: this song was deleted. The set skips it.</p>
            )}
        </div>
    );
}

function TransitionRow({ transition, placed, into, onChange }: {
    transition: SetTransition;
    placed: PlacedTransition | null;
    into: string;
    onChange: (patch: Partial<SetTransition>) => void;
}) {
    const { bars, style } = transition;
    const options = TRANSITION_BARS.includes(bars) ? TRANSITION_BARS : [...TRANSITION_BARS, bars].sort((a, b) => a - b);
    return (
        <div className={`flex items-center gap-1 pl-4 py-1 ${NOTE}`}>
            <select aria-label={`Transition into ${into}`} value={style} className={FIELD}
                onChange={(event) => onChange({ style: event.target.value as TransitionStyle })}>
                {TRANSITION_STYLES.map((s) => <option key={s} value={s}>{STYLE_LABEL[s]}</option>)}
            </select>
            {style !== 'cut' && (
                <>
                    <select aria-label={`Bars of the transition into ${into}`} value={bars} className={FIELD}
                        onChange={(event) => onChange({ bars: Number(event.target.value) })}>
                        {options.map((n) => <option key={n} value={n}>{n}</option>)}
                    </select>
                    {bars === 1 ? 'bar' : 'bars'}
                    {placed && placed.bars < bars && <span className="text-amber-300">(only {placed.bars} fit)</span>}
                </>
            )}
        </div>
    );
}

export default function SetPanel({ onClose }: { onClose: () => void }) {
    const { getSongData, isInitialized, pendingRestore, showToast } = useAppStateSlice(APP_KEYS);
    const [set, setSet] = useState<SongSet>(EMPTY_SET);
    const setRef = useRef(set);
    /** null until both the set and the songs have been read; nothing can be edited before. */
    const [library, setLibrary] = useState<LibrarySong[] | null>(null);
    const [draftName, setDraftName] = useState('');
    const [isKeeping, setIsKeeping] = useState(false);
    const panelRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        let cancelled = false;
        Promise.all([setStore.load(), readLibrary()]).then(([saved, songs]) => {
            if (cancelled) return;
            setRef.current = saved;
            setSet(saved);
            setLibrary(songs);
        }, (err: unknown) => {
            console.error('Reading the set failed:', err);
            if (!cancelled) showToast('Could not read the saved songs.', 'error');
        });
        return () => { cancelled = true; };
    }, [showToast]);

    useEffect(() => {
        panelRef.current?.focus();
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') onClose();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [onClose]);

    const edit = useCallback((change: (current: SongSet) => SongSet): SongSet => {
        const next = change(setRef.current);
        if (next === setRef.current) return next;
        setRef.current = next;
        setSet(next);
        setStore.save(next).catch((err: unknown) => {
            console.error('Saving the set failed:', err);
            showToast('Could not save the set.', 'error');
        });
        return next;
    }, [showToast]);

    const append = ({ id, name, info }: LibrarySong) =>
        edit((current) => addSong(current, { projectId: id, name, fromBar: 0, toBar: info.bars }));

    const keepOpenSong = async () => {
        if (!library) return;
        setIsKeeping(true);
        try {
            const song = await getSongData();
            const id = `${KEPT_PREFIX}${crypto.randomUUID()}`;
            const name = draftName.trim() || nextSongName(library);
            const { ok, error } = await projectStore.saveProject(id, song, { name });
            if (!ok) throw new Error(error);
            const kept: LibrarySong = { id, name, kept: true, info: songInfo(song) };
            setLibrary((songs) => [kept, ...(songs ?? [])]);
            append(kept);
            setDraftName('');
        } catch (err) {
            console.error('Keeping the song failed:', err);
            showToast('Could not save the song.', 'error');
        } finally {
            setIsKeeping(false);
        }
    };

    const deleteSong = async ({ id, name }: LibrarySong) => {
        if (!window.confirm(`Delete "${name}"? This cannot be undone. Sets that use it will show it as missing.`)) return;
        try {
            await projectStore.deleteProject(id);
            setLibrary((songs) => songs && songs.filter((song) => song.id !== id));
        } catch (err) {
            console.error('Deleting the song failed:', err);
            showToast('Could not delete the song.', 'error');
        }
    };

    const infoOf = (projectId: string) => library?.find(({ id }) => id === projectId)?.info ?? null;
    const layout = layoutSet(set, infoOf);
    const seen = new Map<string, number>();
    return (
        <div
            ref={panelRef}
            role="dialog"
            aria-label="Set list"
            tabIndex={-1}
            data-testid="set-panel"
            className="fixed right-4 bottom-[calc(var(--hyphon-bottom-bar-h,2.5rem)+0.5rem)] z-[60] w-96 max-w-[calc(100vw-2rem)] max-h-[70vh] flex flex-col bg-[#111418] border border-zinc-700 rounded-lg shadow-2xl focus:outline-none"
        >
            <div className="flex items-center gap-2 px-3 py-2 border-b border-zinc-700">
                <h2 className="flex-1 text-xs font-bold tracking-wider text-gray-200">SET</h2>
                <span role="status" data-testid="set-duration" className="text-[11px] font-mono text-cyan-200">
                    Total {formatTime(layout.duration)}
                </span>
                <button type="button" className={BUTTON} onClick={onClose} aria-label="Close the set list">×</button>
            </div>
            {!library ? <p className={`p-3 ${NOTE}`}>Reading the saved songs…</p> : (
                <div className="flex-1 overflow-y-auto p-2 space-y-3">
                    {set.songs.length === 0
                        ? <p className={NOTE}>No songs yet. Add the open song, or one you saved before.</p>
                        : (
                            <ol aria-label="Songs in the set, in order">
                                {set.songs.map((song, i) => {
                                    const nth = seen.get(song.projectId) ?? 0;
                                    seen.set(song.projectId, nth + 1);
                                    return (
                                        <li key={`${song.projectId}#${nth}`}>
                                            {i > 0 && (
                                                <TransitionRow
                                                    transition={set.transitions[i - 1]}
                                                    placed={layout.transitions[i - 1]}
                                                    into={song.name || 'the next song'}
                                                    onChange={(patch) => edit((current) => editTransition(current, i - 1, patch))}
                                                />
                                            )}
                                            <SongRow
                                                song={song}
                                                position={i}
                                                count={set.songs.length}
                                                info={infoOf(song.projectId)}
                                                placed={layout.songs[i]}
                                                onMove={(by) => edit((current) => moveSong(current, i, i + by))}
                                                onRemove={() => edit((current) => removeSong(current, i))}
                                                onTrim={(from, to) => edit((current) =>
                                                    trimSong(current, i, from, to, infoOf(song.projectId)?.bars ?? to)).songs[i]}
                                            />
                                        </li>
                                    );
                                })}
                            </ol>
                        )}
                    <form className="space-y-1" onSubmit={(event) => { event.preventDefault(); void keepOpenSong(); }}>
                        <div className="flex items-center gap-1">
                            <input type="text" value={draftName} maxLength={80} placeholder={nextSongName(library)}
                                aria-label="Name for the open song" onChange={(event) => setDraftName(event.target.value)}
                                className={`${FIELD} flex-1 min-w-0`} />
                            <button type="submit" className={BUTTON} disabled={isKeeping || !isInitialized || pendingRestore}>
                                {isKeeping ? 'SAVING…' : 'ADD OPEN SONG'}
                            </button>
                        </div>
                        <p className={NOTE}>This saves a copy. Later edits to the open song do not change the set.</p>
                    </form>
                    {library.length > 0 && (
                        <section aria-label="Saved songs">
                            <h3 className="text-[10px] font-bold tracking-wider text-gray-400">SAVED SONGS</h3>
                            <ul className="space-y-1">
                                {library.map((song) => (
                                    <li key={song.id} className="flex items-center gap-1">
                                        <span className="flex-1 truncate text-[11px] font-mono text-gray-300">{song.name}</span>
                                        <button type="button" className={BUTTON} aria-label={`Add ${song.name} to the set`} onClick={() => append(song)}>ADD</button>
                                        {song.kept && (
                                            <button type="button" className={BUTTON} aria-label={`Delete ${song.name}`} onClick={() => void deleteSong(song)}>DELETE</button>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        </section>
                    )}
                </div>
            )}
        </div>
    );
}
