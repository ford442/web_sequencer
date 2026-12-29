import { describe, expect, it } from 'vitest';
import type { LfoSource, ModSource, RandomSource } from '@/types/modulation';
import { createModSource, divisionSteps, LFO_DIVISIONS } from '../model';
import { modSourceValue, NO_RESET, type ModClock, type ModReset } from '../sources';

const SEED = 1234;
const lfo = (over: Partial<LfoSource> = {}): LfoSource => ({ ...createModSource('lfo', 'a') as LfoSource, ...over });
const random = (smooth = 0): RandomSource => ({ ...createModSource('random', 'r') as RandomSource, smooth });

/** The clock at step `pos` of a straight song at `bpm`. */
const clockAt = (pos: number, bpm = 120): ModClock => {
    const length = 60 / bpm / 4;
    return { pos, seconds: pos * length, length, stepsPerBar: 16 };
};
/** The source at fractional step `step`. */
const at = (source: ModSource, step: number, bpm = 120, reset: ModReset = NO_RESET, seed = SEED) =>
    modSourceValue(source, clockAt(Math.floor(step), bpm), step - Math.floor(step), reset, seed, 0);

describe('LFO shapes', () => {
    const period = (shape: LfoSource['shape'], over: Partial<LfoSource> = {}) =>
        [0, 4, 8, 12].map((step) => at(lfo({ shape, ...over }), step));

    it('draws each shape over one period', () => {
        const near = (values: number[], want: number[]) => values.forEach((v, i) => expect(v).toBeCloseTo(want[i], 6));
        near(period('sine'), [0, 1, 0, -1]);
        near(period('triangle'), [0, 1, 0, -1]);
        near(period('saw'), [-1, -0.5, 0, 0.5]);
        near(period('square'), [1, 1, -1, -1]);
        near(period('custom', { customLfoShape: [0, 0.5, 1, 0.5] }), [-1, 0, 1, 0]);
    });

    it('starts at its phase', () => {
        expect(at(lfo({ phase: 0.25 }), 0)).toBeCloseTo(1, 6);
    });

    it('plays nothing for a drawn shape that was never drawn', () => {
        expect(at(lfo({ shape: 'custom' }), 3)).toBe(0);
    });
});

describe('LFO rate', () => {
    it.each([90, 140])('a synced LFO is on the same phase every bar at %d BPM', (bpm) => {
        for (const division of LFO_DIVISIONS) {
            const period = divisionSteps(division, 16);
            // Every bar; every third for triplets and dotted values; every period past a bar.
            const steps = period > 16 ? period : Number.isInteger(16 / period) ? 16 : 48;
            const source = lfo({ division, shape: 'saw' });
            for (const offset of [0.1, 5.3, 11.7]) {
                const first = at(source, offset, bpm);
                for (let bar = 1; bar <= 8; bar++) expect(at(source, offset + bar * steps, bpm)).toBeCloseTo(first, 5);
            }
        }
    });

    it('a synced LFO takes its period from the tempo and a free one from the clock', () => {
        const free = lfo({ sync: false, rateHz: 2, shape: 'saw' });
        // 0.125 s in: a quarter of the way through a 0.5 s period, wherever the steps are.
        for (const bpm of [90, 140]) expect(at(free, 0.125 / (60 / bpm / 4), bpm)).toBeCloseTo(-0.5, 5);
        const synced = lfo({ shape: 'saw' });
        expect(at(synced, 4, 90)).toBeCloseTo(at(synced, 4, 140), 6);
    });

    it('counts a bar in the song\'s meter', () => {
        expect(divisionSteps('2 bars', 12)).toBe(24);
        expect(divisionSteps('1/4', 12)).toBe(4);
    });

    it('starts over at a reset', () => {
        const reset = { pos: 6, seconds: clockAt(6).seconds, salt: 0 };
        for (const source of [lfo({ shape: 'saw' }), lfo({ shape: 'saw', sync: false, rateHz: 1.7 })]) {
            expect(at(source, 6, 120, reset)).toBeCloseTo(-1, 5);
            expect(at(source, 8.5, 120, reset)).toBeCloseTo(at(source, 2.5), 5);
        }
    });
});

describe('sample and hold', () => {
    it('changes on its own clock only', () => {
        const source = lfo({ shape: 'sh', division: '1/8' });
        const values: number[] = [];
        for (let step = 0; step < 32; step += 0.05) values.push(at(source, step));
        const changes = values.flatMap((v, i) => (i > 0 && v !== values[i - 1] ? [i * 0.05] : []));
        expect(changes).toHaveLength(15);
        changes.forEach((step, i) => expect(step).toBeCloseTo(2 * (i + 1), 1));
        for (const v of values) expect(Math.abs(v)).toBeLessThanOrEqual(1);
    });

    it('draws a new sequence for every note, the same one for every pattern', () => {
        const source = lfo({ shape: 'sh', division: '1/16' });
        const run = (reset: ModReset) => [0, 1, 2, 3].map((i) => at(source, reset.pos + i, 120, reset));
        expect(run({ pos: 32, seconds: 4, salt: 0 })).toEqual(run({ pos: 64, seconds: 8, salt: 0 }));
        expect(run({ pos: 32, seconds: 4, salt: 33 })).not.toEqual(run({ pos: 64, seconds: 8, salt: 65 }));
    });
});

describe('random', () => {
    const steps = Array.from({ length: 64 }, (_, i) => i);

    it('is a new value on every step, held through it', () => {
        const values = steps.map((s) => at(random(), s));
        expect(new Set(values).size).toBe(64);
        for (const s of steps) expect(at(random(), s + 0.9)).toBe(values[s]);
        expect(Math.min(...values)).toBeLessThan(-0.8);
        expect(Math.max(...values)).toBeGreaterThan(0.8);
        expect(Math.abs(values.reduce((a, b) => a + b) / 64)).toBeLessThan(0.25);
    });

    it('comes from the song\'s seed', () => {
        const run = (seed: number) => steps.map((s) => at(random(), s, 120, NO_RESET, seed));
        expect(run(7)).toEqual(run(7));
        expect(run(7)).not.toEqual(run(8));
    });

    it('glides from the last value over the smoothing', () => {
        const [from, to] = [at(random(), 4), at(random(), 5)];
        expect(at(random(0.5), 5)).toBeCloseTo(from, 6);
        expect(at(random(0.5), 5.25)).toBeCloseTo((from + to) / 2, 6);
        expect(at(random(0.5), 5.5)).toBeCloseTo(to, 6);
        expect(at(random(1), 5.999)).toBeCloseTo(to, 2);
    });
});
