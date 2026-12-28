/**
 * SET mode's data (#1818): which saved songs play, in what order, trimmed to
 * which bars, and how one goes over into the next. Pure: no storage, no audio.
 *
 * `transitions[i]` joins `songs[i]` and `songs[i + 1]`, so there is always one
 * less of them. They belong to the join, not to a song: reordering songs leaves
 * the transitions where they are.
 */

export const TRANSITION_STYLES = ['cut', 'fade', 'bassSwap'] as const;
export type TransitionStyle = (typeof TRANSITION_STYLES)[number];

export interface SetSong {
    /** Project in the ProjectStore. */
    projectId: string;
    /** Its name when it was added, so that a deleted project can still be named. */
    name: string;
    /** Bars `[fromBar, toBar)` of the song, counted from 0. */
    fromBar: number;
    toBar: number;
}

export interface SetTransition {
    /** Bars in which both songs play. A `cut` keeps the number but has no overlap. */
    bars: number;
    style: TransitionStyle;
}

export interface SongSet {
    songs: SetSong[];
    transitions: SetTransition[];
}

/** What the layout has to know about a song. */
export interface SongInfo {
    /** Whole bars, the last one counted even when the song ends inside it. */
    bars: number;
    /** Seconds the song takes from bar line `from` to bar line `to`, at its own tempo. */
    seconds(from: number, to: number): number;
    /** Quarter notes per minute, where the song begins. */
    tempo: number;
    /** The tempo changes along the song (#1828). */
    tempoChanges: boolean;
}

export const EMPTY_SET: SongSet = { songs: [], transitions: [] };
export const DEFAULT_TRANSITION: SetTransition = { bars: 16, style: 'fade' };
export const MAX_TRANSITION_BARS = 64;

// ── edits ────────────────────────────────────────────────────────────────────

export function addSong(set: SongSet, song: SetSong): SongSet {
    return {
        songs: [...set.songs, song],
        transitions: set.songs.length > 0 ? [...set.transitions, DEFAULT_TRANSITION] : [],
    };
}

/** Removes a song and the transition into it (the first song has none: the one out of it goes). */
export function removeSong(set: SongSet, index: number): SongSet {
    if (!set.songs[index]) return set;
    const join = Math.max(0, index - 1);
    return {
        songs: set.songs.filter((_, i) => i !== index),
        transitions: set.transitions.filter((_, i) => i !== join),
    };
}

export function moveSong(set: SongSet, from: number, to: number): SongSet {
    if (from === to || !set.songs[from] || !set.songs[to]) return set;
    const songs = set.songs.slice();
    songs.splice(to, 0, ...songs.splice(from, 1));
    return { ...set, songs };
}

/** Trims a song to bars `[fromBar, toBar)`, kept inside the song and at least one bar long. */
export function trimSong(set: SongSet, index: number, fromBar: number, toBar: number, bars: number): SongSet {
    return {
        ...set,
        songs: set.songs.map((song, i) => (i === index ? { ...song, ...clampTrim(fromBar, toBar, bars) } : song)),
    };
}

export function editTransition(set: SongSet, index: number, patch: Partial<SetTransition>): SongSet {
    return { ...set, transitions: set.transitions.map((t, i) => (i === index ? { ...t, ...patch } : t)) };
}

function clampTrim(fromBar: number, toBar: number, bars: number): { fromBar: number; toBar: number } {
    const from = Math.max(0, Math.min(Math.floor(fromBar), bars - 1));
    return { fromBar: from, toBar: Math.max(from + 1, Math.min(Math.floor(toBar), bars)) };
}

// ── layout ───────────────────────────────────────────────────────────────────

export interface PlacedSong {
    /** Seconds from the start of the set. */
    start: number;
    end: number;
    /** The trim, inside the song as it is now (the project may have become shorter). */
    fromBar: number;
    toBar: number;
}

export interface PlacedTransition {
    start: number;
    end: number;
    /** Bars that really overlap: fewer than asked for when a song is too short, 0 for a cut. */
    bars: number;
}

export interface SetLayout {
    /** Per `set.songs`; null = missing. */
    songs: (PlacedSong | null)[];
    /** Per `set.transitions`; null = not played, because a song next to it is missing. */
    transitions: (PlacedTransition | null)[];
    /** Seconds. */
    duration: number;
}

/**
 * Seconds that `bars` bars take while a bar goes from `from` to `to` seconds
 * long, the tempo changing evenly from bar to bar (the integral of 1 / rate).
 * Counted in bars, not beats, so songs in different meters keep their bar lines
 * together.
 */
export function rampSeconds(bars: number, from: number, to: number): number {
    const x = from / to - 1;
    return bars * from * (x === 0 ? 1 : Math.log1p(x) / x);
}

/**
 * Where everything sounds. Missing songs (`infoOf` gives null) are skipped: the
 * songs around them are joined by the transition into the later one. A transition
 * goes from the length of the outgoing song's bar at its beginning to that of the
 * incoming song's bar at its end, whatever the songs' own tempos do between.
 */
export function layoutSet(set: SongSet, infoOf: (projectId: string) => SongInfo | null): SetLayout {
    const songs = set.songs.map((): PlacedSong | null => null);
    const transitions = set.transitions.map((): PlacedTransition | null => null);
    let clock = 0;
    let previous: { placed: PlacedSong; info: SongInfo; barsLeft: number } | null = null;
    set.songs.forEach((song, i) => {
        const info = infoOf(song.projectId);
        if (!info) return;
        const trim = clampTrim(song.fromBar, song.toBar, info.bars);
        const length = trim.toBar - trim.fromBar;
        const placed: PlacedSong = { ...trim, start: clock, end: clock };
        let overlap = 0;
        if (previous) {
            const { bars, style } = set.transitions[i - 1];
            // A song cannot fade out before it has finished fading in.
            overlap = style === 'cut' ? 0 : Math.min(bars, previous.barsLeft, length);
            const out = previous.placed.toBar - overlap;
            const into = trim.fromBar + overlap;
            placed.start = clock - previous.info.seconds(out, out + overlap);
            clock = placed.start + rampSeconds(overlap, previous.info.seconds(out, out + 1), info.seconds(into, into + 1));
            previous.placed.end = clock;
            transitions[i - 1] = { start: placed.start, end: clock, bars: overlap };
        }
        clock += info.seconds(trim.fromBar + overlap, trim.toBar);
        placed.end = clock;
        songs[i] = placed;
        previous = { placed, info, barsLeft: length - overlap };
    });
    return { songs, transitions, duration: clock };
}

// ── reading a saved set ──────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function normalizeSong(raw: unknown): SetSong | null {
    if (!isRecord(raw) || typeof raw.projectId !== 'string' || !raw.projectId) return null;
    const { projectId, fromBar, toBar } = raw;
    if (!Number.isFinite(fromBar) || !Number.isFinite(toBar)) return null;
    return {
        projectId,
        name: typeof raw.name === 'string' ? raw.name : '',
        ...clampTrim(fromBar as number, toBar as number, Infinity),
    };
}

function normalizeTransition(raw: unknown): SetTransition {
    if (!isRecord(raw)) return DEFAULT_TRANSITION;
    return {
        bars: Number.isFinite(raw.bars)
            ? Math.max(1, Math.min(MAX_TRANSITION_BARS, Math.round(raw.bars as number)))
            : DEFAULT_TRANSITION.bars,
        style: TRANSITION_STYLES.find((style) => style === raw.style) ?? DEFAULT_TRANSITION.style,
    };
}

/** A set from a file: broken songs are dropped, with the transition a removal would take along. */
export function normalizeSet(raw: unknown): SongSet {
    if (!isRecord(raw) || !Array.isArray(raw.songs)) return EMPTY_SET;
    const savedSongs = raw.songs as unknown[];
    const savedTransitions = Array.isArray(raw.transitions) ? (raw.transitions as unknown[]) : [];
    const songs: SetSong[] = [];
    const transitions: SetTransition[] = [];
    savedSongs.forEach((item, i) => {
        const song = normalizeSong(item);
        if (!song) return;
        if (songs.length > 0) transitions.push(normalizeTransition(savedTransitions[i - 1]));
        songs.push(song);
    });
    return { songs, transitions };
}
