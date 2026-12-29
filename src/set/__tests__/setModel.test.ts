import { describe, expect, it } from 'vitest';
import {
    addSong, DEFAULT_TRANSITION, editTransition, EMPTY_SET, layoutSet, moveSong, normalizeSet, rampSeconds,
    removeSong, trimSong, type SongInfo, type SongSet, type TransitionStyle,
} from '../setModel';

/** A song in 4/4. */
const at = (tempo: number, bars: number): SongInfo => ({ tempo, bars, seconds: (from, to) => (to - from) * (240 / tempo), tempoChanges: false });

const LIBRARY: Record<string, SongInfo> = { a: at(128, 64), b: at(138, 64), c: at(120, 32), short: at(120, 4) };
const infoOf = (id: string) => LIBRARY[id] ?? null;

function setOf(ids: string[], joins: [number, TransitionStyle][] = []): SongSet {
    return {
        songs: ids.map((id) => ({ projectId: id, name: id, fromBar: 0, toBar: LIBRARY[id]?.bars ?? 8 })),
        transitions: ids.slice(1).map((_, i) => ({ bars: joins[i]?.[0] ?? 16, style: joins[i]?.[1] ?? 'fade' })),
    };
}

describe('set edits', () => {
    it('keeps one transition per join through add, move and remove', () => {
        let set = EMPTY_SET;
        for (const id of ['a', 'b', 'c']) set = addSong(set, { projectId: id, name: id, fromBar: 0, toBar: 8 });
        expect(set.transitions).toEqual([DEFAULT_TRANSITION, DEFAULT_TRANSITION]);

        set = editTransition(set, 0, { bars: 4 });
        set = editTransition(set, 1, { style: 'cut' });
        const moved = moveSong(set, 2, 0);
        expect(moved.songs.map((s) => s.projectId)).toEqual(['c', 'a', 'b']);
        expect(moved.transitions).toBe(set.transitions);

        // The join into the removed song goes; for the first song, the one out of it.
        expect(removeSong(set, 1).transitions).toEqual([set.transitions[1]]);
        expect(removeSong(set, 2).transitions).toEqual([set.transitions[0]]);
        expect(removeSong(set, 0).transitions).toEqual([set.transitions[1]]);
        expect(removeSong(setOf(['a']), 0)).toEqual(EMPTY_SET);
    });

    it('leaves the set alone when a move goes past either end', () => {
        const set = setOf(['a', 'b']);
        expect(moveSong(set, 0, -1)).toBe(set);
        expect(moveSong(set, 1, 2)).toBe(set);
    });

    it('trims inside the song and never to nothing', () => {
        const trim = (from: number, to: number) => {
            const { fromBar, toBar } = trimSong(setOf(['a']), 0, from, to, 64).songs[0];
            return [fromBar, toBar];
        };
        expect(trim(8, 40)).toEqual([8, 40]);
        expect(trim(-5, 900)).toEqual([0, 64]);
        expect(trim(20, 10)).toEqual([20, 21]);
        expect(trim(900, 900)).toEqual([63, 64]);
    });
});

describe('rampSeconds', () => {
    it('is the integral of the bar length over an even tempo change', () => {
        const [from, to, bars] = [240 / 128, 240 / 138, 16];
        const n = 20_000;
        let sum = 0;
        for (let i = 0; i < n; i++) sum += (bars / n) / (1 / from + (1 / to - 1 / from) * ((i + 0.5) / n));
        expect(rampSeconds(bars, from, to)).toBeCloseTo(sum, 7);
        // As long backwards as forwards.
        expect(rampSeconds(bars, to, from)).toBeCloseTo(sum, 7);
    });

    it('is exact for equal and nearly equal tempos', () => {
        expect(rampSeconds(16, 2, 2)).toBe(32);
        expect(rampSeconds(16, 2, 2 + 1e-13)).toBeCloseTo(32, 10);
    });
});

describe('layoutSet', () => {
    it('overlaps two songs for the length of their transition', () => {
        const { songs: [a, b], transitions: [join], duration } = layoutSet(setOf(['a', 'b']), infoOf);
        const mix = rampSeconds(16, 240 / 128, 240 / 138);
        expect(a!.start).toBe(0);
        expect(b!.start).toBeCloseTo(48 * 240 / 128, 9);
        expect(a!.end).toBeCloseTo(b!.start + mix, 9);
        expect(join).toEqual({ start: b!.start, end: a!.end, bars: 16 });
        expect(duration).toBeCloseTo(48 * 240 / 128 + mix + 48 * 240 / 138, 9);
        expect(b!.end).toBe(duration);
    });

    it('puts songs end to end at a cut', () => {
        const { songs, transitions, duration } = layoutSet(setOf(['a', 'b'], [[16, 'cut']]), infoOf);
        expect(songs[1]!.start).toBeCloseTo(songs[0]!.end, 9);
        expect(transitions[0]!.bars).toBe(0);
        expect(duration).toBeCloseTo(64 * 240 / 128 + 64 * 240 / 138, 9);
    });

    it('shortens a transition to what the songs around it have left', () => {
        // Four bars: the fade in takes three, so one is left to fade out over.
        const { transitions, songs, duration } = layoutSet(setOf(['a', 'short', 'c'], [[3, 'fade'], [16, 'fade']]), infoOf);
        expect(transitions.map((t) => t!.bars)).toEqual([3, 1]);
        expect(songs[2]!.start).toBeCloseTo(transitions[0]!.end, 9);
        expect(songs[2]!.end).toBe(duration);
    });

    it('skips a missing song and joins its neighbours', () => {
        const set = setOf(['a', 'gone', 'b'], [[4, 'fade'], [8, 'bassSwap']]);
        const { songs, transitions, duration } = layoutSet(set, infoOf);
        expect(songs[1]).toBeNull();
        expect(transitions[0]).toBeNull();
        expect(transitions[1]!.bars).toBe(8);
        expect(duration).toBeCloseTo(layoutSet(setOf(['a', 'b'], [[8, 'fade']]), infoOf).duration, 9);

        const first = layoutSet(setOf(['gone', 'a']), infoOf);
        expect(first.songs[1]!.start).toBe(0);
        expect(first.transitions).toEqual([null]);
        expect(layoutSet(setOf(['gone']), infoOf).duration).toBe(0);
        expect(layoutSet(EMPTY_SET, infoOf).duration).toBe(0);
    });

    it('fits a trim into a project that has become shorter, without touching the set', () => {
        const set = setOf(['short']);
        set.songs[0] = { ...set.songs[0], fromBar: 2, toBar: 40 };
        expect(layoutSet(set, infoOf).songs[0]).toMatchObject({ fromBar: 2, toBar: 4 });
        expect(set.songs[0].toBar).toBe(40);
    });
});

describe('layoutSet with a song whose tempo changes', () => {
    // 32 bars at 120 BPM, then at 60.
    const line = (bar: number) => 2 * Math.min(bar, 32) + 4 * Math.max(0, bar - 32);
    const slows: SongInfo = { tempo: 120, bars: 64, tempoChanges: true, seconds: (from, to) => line(to) - line(from) };
    const library = (id: string) => (id === 'slows' ? slows : LIBRARY[id] ?? null);
    const song = (projectId: string, fromBar: number, toBar: number) => ({ projectId, name: '', fromBar, toBar });

    it('takes every bar at the length it has in the song', () => {
        const { songs } = layoutSet({ songs: [song('slows', 30, 34)], transitions: [] }, library);
        expect(songs[0]).toMatchObject({ start: 0, end: 12 });
    });

    it('ramps between the tempos the two songs have where they join', () => {
        const { songs, duration } = layoutSet({
            songs: [song('slows', 0, 64), song('c', 0, 32)], transitions: [{ bars: 16, style: 'fade' }],
        }, library);
        // 48 bars alone, 16 from 60 to 120 BPM, 16 alone at 120.
        expect(songs[1]?.start).toBeCloseTo(128, 9);
        expect(duration).toBeCloseTo(128 + rampSeconds(16, 4, 2) + 32, 9);
    });
});

describe('normalizeSet', () => {
    it('gives back what was saved', () => {
        const set = setOf(['a', 'b', 'a'], [[4, 'cut'], [32, 'bassSwap']]);
        expect(normalizeSet(JSON.parse(JSON.stringify(set)))).toEqual(set);
    });

    it('drops broken songs with their transition and repairs the rest', () => {
        const { songs: [a, b], transitions } = setOf(['a', 'b']);
        expect(normalizeSet({
            songs: [a, { projectId: 7 }, { ...b, fromBar: null }, { ...b, fromBar: -3.5, toBar: -9 }],
            transitions: [transitions[0], transitions[0], { bars: 1e9, style: 'warp' }],
        })).toEqual({ songs: [a, { ...b, fromBar: 0, toBar: 1 }], transitions: [{ bars: 64, style: 'fade' }] });
    });

    it.each([null, 3, 'x', [], { songs: 'x' }])('reads %j as an empty set', (raw) => {
        expect(normalizeSet(raw)).toEqual(EMPTY_SET);
    });
});
