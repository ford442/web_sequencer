import { describe, expect, it } from 'vitest';
import type { SavedSongData } from '@/types';
import { songInfo } from '../songInfo';

const song = (fields: Partial<SavedSongData>) => fields as SavedSongData;
const clip = (startStep: number, lengthSteps: number) =>
    ({ id: `clip-${startStep}`, track: 'kick' as const, patternSlot: 0, startStep, lengthSteps, loop: true });

describe('songInfo', () => {
    it('counts bars up to the end of the last clip, not to the loop point', () => {
        const info = songInfo(song({ tempo: 128, arrangement: { clips: [clip(0, 64), clip(64, 32)], lengthSteps: 512 } }));
        expect(info).toMatchObject({ bars: 6, tempo: 128, tempoChanges: false });
        expect(info.seconds(1, 3)).toBeCloseTo(3.75, 12);
    });

    it('counts a bar the song ends in as a whole one', () => {
        expect(songInfo(song({ tempo: 120, arrangement: { clips: [clip(0, 17)], lengthSteps: 17 } })).bars).toBe(2);
    });

    it('counts in the song\'s own meter', () => {
        const info = songInfo(song({ tempo: 120, timeSignature: [3, 4], stepCount: 12, arrangement: { clips: [clip(0, 48)], lengthSteps: 48 } }));
        expect(info.bars).toBe(4);
        expect(info.seconds(0, 1)).toBeCloseTo(1.5, 12);
    });

    it('reads Song Mode rows of songs saved before the arrangement', () => {
        expect(songInfo(song({ tempo: 120, songStructure: [{ kick: 0 }, { kick: 1 }, {}] })).bars).toBe(4);
    });

    it('takes one pass of the pattern when there are no clips, and the default tempo when there is none', () => {
        const info = songInfo(song({ stepCount: 64, arrangement: { clips: [], lengthSteps: 512 } }));
        expect(info).toMatchObject({ bars: 4, tempo: 120 });
        expect(info.seconds(0, 1)).toBeCloseTo(2, 12);
    });

    it('follows the tempo and the meter along the song', () => {
        const info = songInfo(song({
            tempo: 120, arrangement: { clips: [clip(0, 56)], lengthSteps: 56 },
            tempoMap: { tempo: [{ id: 'a', beat: 8, bpm: 60, curve: 'step' }], meter: [{ id: 'm', bar: 2, numerator: 3, denominator: 4 }] },
        }));
        // Two bars of 4/4 at 120 BPM, then two of 3/4 at 60.
        expect(info).toMatchObject({ bars: 4, tempo: 120, tempoChanges: true });
        expect([info.seconds(0, 2), info.seconds(2, 3), info.seconds(0, 4)]).toEqual([4, 3, 10]);
    });
});
