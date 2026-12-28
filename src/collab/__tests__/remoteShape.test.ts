import { describe, expect, it } from 'vitest';
import type { SavedSongData } from '@/types';
import { normalizeLoadedSong } from '@/hooks/useSongStorage/migrate';
import { BOUND_SONG_FIELDS, readBoundStores } from '../appBindings';
import type { SongField } from '../binding';
import { readSongFromDoc, songToDoc } from '../codec';
import { fitsSongField } from '../remoteShape';
import { loadSongFixtures } from './songFixtures';

const fixtures = await loadSongFixtures();
const defaults = readSongFromDoc(songToDoc(readBoundStores() as unknown as SavedSongData));

type Song = Partial<Record<SongField, unknown>>;

/** The fields of `song` that would not be shown. */
const misfits = (song: Song): SongField[] =>
    BOUND_SONG_FIELDS.filter((f) => song[f] !== undefined && !fitsSongField(f, song[f], (other) => song[other]));

/** A deep copy of the default song with `change` made to it. */
function changed(change: (song: Record<string, never>) => void): Song {
    const song = structuredClone(defaults) as unknown as Record<string, never>;
    change(song);
    return song as Song;
}

/** Assign through a path, as an edit from elsewhere can write anything anywhere. */
function put(path: string, value: unknown): Song {
    return changed((song) => {
        const keys = path.split('.');
        const last = keys.pop()!;
        let at = song as unknown as Record<string, unknown>;
        for (const key of keys) at = at[key] as Record<string, unknown>;
        at[last] = value;
    });
}

describe('fitsSongField', () => {
    it('accepts the song the app starts with', () => {
        expect(misfits(defaults as Song)).toEqual([]);
    });

    it.each(fixtures)('accepts $name as the app holds it', ({ song }) => {
        const held = readSongFromDoc(songToDoc(normalizeLoadedSong(song, defaults) as SavedSongData));
        expect(misfits(held as Song)).toEqual([]);
    });

    it.each<[SongField, string, unknown]>([
        ['tempo', 'tempo', 'x'],
        ['tempo', 'tempo', 0],
        ['tempo', 'tempo', 1e9],
        ['swing', 'swing', null],
        ['stepCount', 'stepCount', 0],
        ['stepCount', 'stepCount', 1e6],
        ['timeSignature', 'timeSignature', [4, 0]],
        ['timeSignature', 'timeSignature', '4/4'],
        ['trackLengths', 'trackLengths', { kick: -1 }],
        ['pattern', 'pattern', 'a string'],
        ['pattern', 'pattern.kick', null],
        ['pattern', 'pattern.kick.steps', {}],
        ['pattern', 'pattern.kick.steps.0', 'C4'],
        ['pattern', 'pattern.kick.steps.0', { note: 60, velocity: 1 }],
        ['pattern', 'pattern.kick.steps.0', { note: 'C4' }],
        ['pattern', 'pattern.kick.steps.0', { note: 'C4', velocity: 1, chord: 'C' }],
        ['pattern', 'pattern.kick.steps.0', { note: 'C4', velocity: 1, pan: { x: 1 } }],
        ['pattern', 'pattern.kick.steps', Array(100_000).fill(null)],
        ['pattern', 'pattern.kick.locks', { pitch: [0.5] }],
        ['pattern', 'pattern.kick.locks', { pitch: { values: [1.5] } }],
        ['pattern', 'pattern.kick.locks', { pitch: { values: ['x'] } }],
        ['pattern', 'pattern.kick.locks', { pitch: { values: [0.5], smooth: 'yes' } }],
        ['pattern', 'pattern.sampler', []],
        ['trackStorage', 'trackStorage.kick.0', 7],
        ['trackStorage', 'trackStorage.sampler.0', { steps: [] }],
        ['activeTrackSlots', 'activeTrackSlots.kick', 99],
        ['activeTrackSlots', 'activeTrackSlots', {}],
        ['params', 'params.synthA.filterCutoff', 'high'],
        ['params', 'params.synthA', []],
        ['params', 'params.sampler', []],
        ['params', 'params', { synthA: {} }],
        ['ttsPhrases', 'ttsPhrases', ['only one']],
        ['ttsPhrases', 'ttsPhrases.0', 5],
        ['arrangement', 'arrangement.lengthSteps', 1e7],
        ['arrangement', 'arrangement.clips', 'none'],
        ['arrangement', 'arrangement.range', { startStep: 0, endStep: 1e9, mode: 'loop' }],
        ['arrangement', 'arrangement.clips', [{ startStep: 1e7, lengthSteps: 1 }]],
        ['mixer', 'mixer', 'loud'],
        ['mixer', 'mixer.kick', 7],
        ['mixer', 'mixer.kick.gainDb', '0'],
        ['mixer', 'mixer.kick.reverbSend', 40],
        ['mixer', 'mixer.kick.mute', 1],
        ['mixer', 'mixer.audio-1.eq.lowGain', 'up'],
        ['session', 'session.columns.kick', null],
        ['session', 'session.quantization', 'whenever'],
        ['session', 'session.scenes', {}],
        ['automationLanes', 'automationLanes', [{ id: 'a' }]],
        ['automationLanes', 'automationLanes', 'lanes'],
        ['audioGraph', 'audioGraph', { graph: { nodes: Array(5000).fill({}), edges: [] } }],
    ])('refuses a %s with %s = %j', (field, path, value) => {
        expect(misfits(put(path, value))).toEqual([field]);
    });

    it('refuses a step count that would cut the arrangement into a page of measures', () => {
        const song = changed((s) => {
            Object.assign(s, { stepCount: 64, arrangement: { clips: [], lengthSteps: 64 * 2000 } });
        });
        expect(misfits(song)).toEqual([]);
        expect(fitsSongField('stepCount', 1, (f) => song[f])).toBe(false);
    });

    it('lets through what a newer build may have added, when it is plain data', () => {
        expect(misfits(put('params.synthA.shimmer', { depth: 0.4, on: true }))).toEqual([]);
        expect(misfits(put('pattern.kick.steps.0', { note: 'C4', velocity: 1, sparkle: 0.3 }))).toEqual([]);
        expect(misfits(put('pattern.kick.locks', { pitch: { values: [null, 0.5], smooth: true } }))).toEqual([]);
        expect(misfits(put('params.synthA.shimmer', Array(20_000).fill(0)))).toEqual(['params']);
        let deep: unknown = 1;
        for (let i = 0; i < 5000; i++) deep = [deep];
        expect(misfits(put('params.synthA.shimmer', deep))).toEqual(['params']);
    });
});
