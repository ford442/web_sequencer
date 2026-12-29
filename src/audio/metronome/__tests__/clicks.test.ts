import { describe, expect, it } from 'vitest';
import { transportGrid } from '@/utils/songMeter';
import type { TimeSignature } from '@/utils/musicTheory';
import { createTempoMap } from '@/arrangement/tempoMap';
import { clicksForStep, countInClicks, countInSeconds, type Click } from '../clicks';

const grid = (timeSignature: TimeSignature) => transportGrid({ stepCount: 32, timeSignature });

/** What a run of `steps` steps schedules when the clock swings by `swing` (0 to 1), from step `from`. */
function run(timeSignature: TimeSignature, steps: number, { swing = 0, tempo = 120, from = 0 } = {}): Click[] {
    const T = 60 / (tempo * 4);
    return Array.from({ length: steps }, (_, i) => from + i).flatMap((absStep) => clicksForStep({
        step: absStep,
        absStep,
        time: absStep * T + (absStep % 2 ? swing * T * 0.5 : 0),
        first: absStep === from,
    }, grid(timeSignature), tempo));
}

const at = (clicks: Click[]) => clicks.map((c) => Number(c.at.toFixed(6)));
const accents = (clicks: Click[]) => clicks.flatMap((c, i) => (c.accent ? [i] : []));

describe('clicksForStep', () => {
    it('clicks every beat of 4/4 and accents the bar', () => {
        const clicks = run([4, 4], 32);
        expect(at(clicks)).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5]);
        expect(accents(clicks)).toEqual([0, 4]);
    });

    it.each<[TimeSignature, number, number]>([
        // meter, steps between clicks, clicks to a bar
        [[3, 4], 4, 3],
        [[6, 8], 6, 2],
        [[7, 8], 2, 7],
        [[5, 4], 4, 5],
        [[12, 8], 6, 4],
    ])('follows %j', (meter, beatSteps, perBar) => {
        const clicks = run(meter, beatSteps * perBar * 2);
        expect(at(clicks)).toEqual(Array.from({ length: perBar * 2 }, (_, i) => Number((i * beatSteps * 0.125).toFixed(6))));
        expect(accents(clicks)).toEqual([0, perBar]);
    });

    it('stays straight when the song swings, even where a beat is an odd step', () => {
        for (const meter of [[4, 4], [7, 8], [5, 16]] as TimeSignature[]) {
            expect(at(run(meter, 40, { swing: 1 })).slice(0, 9)).toEqual(at(run(meter, 40)).slice(0, 9));
        }
        // 5/16: every step is a beat, so half of them are swung by the clock.
        expect(at(run([5, 16], 6, { swing: 1 }))).toEqual([0, 0.125, 0.25, 0.375, 0.5, 0.625]);
    });

    it('clicks the first beat of a run that begins on an odd step', () => {
        expect(at(run([5, 16], 3, { from: 5 }))).toEqual([0.625, 0.75, 0.875]);
    });
});

describe('a count-in', () => {
    it('ends as the run begins, with every bar accented', () => {
        const seconds = countInSeconds(2, grid([3, 4]), 90);
        expect(seconds).toBeCloseTo(4, 9);
        const clicks = countInClicks(10, seconds, grid([3, 4]), 90);
        expect(clicks).toHaveLength(6);
        expect(clicks[0].at).toBeCloseTo(6, 9);
        expect(clicks[5].at).toBeCloseTo(10 - 60 / 90, 9);
        expect(accents(clicks)).toEqual([0, 3]);
    });

    it('is none for no bars', () => {
        expect(countInClicks(10, countInSeconds(0, grid([4, 4]), 120), grid([4, 4]), 120)).toEqual([]);
    });
});

describe('a song whose meter and tempo change (#1828)', () => {
    it('clicks its bars, and an odd beat after a step of the tempo there', () => {
        const map = createTempoMap({ tempo: 120, tempoMap: { meter: [{ bar: 1, numerator: 7, denominator: 8 }] } });
        const song = { gridAt: map.gridAt };
        const at = (step: number, stepSeconds?: number) =>
            clicksForStep({ step, absStep: step, time: 5, first: false }, grid([4, 4]), 120, { ...song, stepSeconds });
        expect(at(16)).toEqual([{ at: 5, accent: true }]);
        // The bar of 7/8 is 14 steps: the next one begins on step 30, where 4/4 has no beat.
        expect(at(30)).toEqual([{ at: 5, accent: true }]);
        expect(at(32)).toHaveLength(clicksForStep({ step: 2, absStep: 2, time: 5, first: false }, grid([7, 8]), 120).length);
        const sixteenths = createTempoMap({ tempo: 120, tempoMap: { meter: [{ bar: 0, numerator: 5, denominator: 16 }] } });
        expect(clicksForStep({ step: 4, absStep: 4, time: 5, first: false }, grid([4, 4]), 120, { gridAt: sixteenths.gridAt, stepSeconds: 0.2 }))
            .toContainEqual({ at: 5.2, accent: true });
    });
});
