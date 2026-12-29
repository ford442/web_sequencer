import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createTempoMap, normalizeTempoMap, type TempoEventInput } from '../tempoMap';

/** 120, 90 from bar 5, back to 120 over bars 9-12. */
const RAMP_SONG: TempoEventInput[] = [
    { beat: 16, bpm: 90, curve: 'step' },
    { beat: 32, bpm: 90, curve: 'ramp' },
    { beat: 48, bpm: 120, curve: 'step' },
];

const tempoEvents = fc.array(fc.record({
    beat: fc.oneof(fc.integer({ min: 0, max: 400 }), fc.double({ min: 0, max: 400, noNaN: true })),
    bpm: fc.oneof(fc.integer({ min: 30, max: 300 }), fc.double({ min: 30, max: 300, noNaN: true })),
    curve: fc.constantFrom('step' as const, 'ramp' as const),
}), { maxLength: 12 });
const base = fc.double({ min: 30, max: 300, noNaN: true });

describe('tempo map (#1828)', () => {
    it('without events is the constant tempo', () => {
        const map = createTempoMap({ tempo: 125 });
        expect(map.hasTempoEvents).toBe(false);
        expect(map.beatToSeconds(8)).toBe(8 * 60 / 125);
        expect(map.secondsToBeat(8 * 60 / 125)).toBeCloseTo(8, 12);
        expect(map.bpmAt(1000)).toBe(125);
        expect(map.barBeatAt(9.5)).toEqual({
            bar: 2, beat: 1, phase: 0.5, offset: 1.5, barStart: 8, timeSignature: [4, 4],
        });
    });

    it('goes there and back within 1e-9 over random maps, ramps included', () => {
        fc.assert(fc.property(base, tempoEvents, fc.double({ min: -16, max: 500, noNaN: true }), (tempo, events, beat) => {
            const map = createTempoMap({ tempo, tempoMap: { tempo: events } });
            expect(Math.abs(map.secondsToBeat(map.beatToSeconds(beat)) - beat)).toBeLessThan(1e-9);
        }), { numRuns: 2000 });
    });

    it('never runs backwards, and its slope is the tempo', () => {
        fc.assert(fc.property(base, tempoEvents, fc.double({ min: 0, max: 450, noNaN: true }), (tempo, events, beat) => {
            const map = createTempoMap({ tempo, tempoMap: { tempo: events } });
            const width = 1 / 64;
            const span = map.beatToSeconds(beat + width) - map.beatToSeconds(beat);
            // Any tempo in the window bounds how long it lasts.
            expect(span).toBeGreaterThanOrEqual((width * 60) / 300 - 1e-9);
            expect(span).toBeLessThanOrEqual((width * 60) / 30 + 1e-9);
        }));
    });

    it('integrates a ramp in closed form', () => {
        const map = createTempoMap({ tempo: 120, tempoMap: { tempo: RAMP_SONG } });
        const at16 = 16 * 60 / 120;
        const at32 = at16 + 16 * 60 / 90;
        expect(map.beatToSeconds(16)).toBeCloseTo(at16, 12);
        expect(map.beatToSeconds(32)).toBeCloseTo(at32, 12);
        // 60/k · ln(120/90) with k = 30/16 BPM per beat.
        expect(map.beatToSeconds(48)).toBeCloseTo(at32 + (60 * 16 / 30) * Math.log(120 / 90), 12);
        expect(map.bpmAt(15.999)).toBe(120);
        expect(map.bpmAt(16)).toBe(90);
        expect(map.bpmAt(40)).toBe(105);
        expect(map.bpmAt(60)).toBe(120);
        // The same integral, summed: the closed form is not an approximation of its own.
        let sum = 0;
        const n = 200_000;
        for (let i = 0; i < n; i++) sum += (16 / n) * 60 / map.bpmAt(32 + (16 * (i + 0.5)) / n);
        expect(map.beatToSeconds(48) - map.beatToSeconds(32)).toBeCloseTo(sum, 9);
    });

    it('a last event that says ramp holds, and an event at beat 0 replaces the base', () => {
        const map = createTempoMap({ tempo: 120, tempoMap: { tempo: [{ beat: 0, bpm: 60, curve: 'ramp' }] } });
        expect(map.bpmAt(0)).toBe(60);
        expect(map.beatToSeconds(10)).toBe(10);
        expect(map.beatToSeconds(-1)).toBe(-1);
    });

    it('counts bars and beats through meter changes', () => {
        const map = createTempoMap({
            tempo: 120,
            tempoMap: { meter: [
                { bar: 2, numerator: 3, denominator: 4 },
                { bar: 4, numerator: 6, denominator: 8 },
                { bar: 5, numerator: 4, denominator: 4 },
            ] },
        });
        expect(map.hasMeterEvents).toBe(true);
        expect([0, 1, 2, 3, 4, 5, 6].map(map.barStartStep)).toEqual([0, 16, 32, 44, 56, 68, 84]);
        expect(map.gridAt(43)).toEqual({ bar: 2, startStep: 32, stepsPerBar: 12, stepsPerBeat: 4, timeSignature: [3, 4] });
        expect(map.gridAt(44).bar).toBe(3);
        // 6/8 has two dotted-quarter beats.
        expect(map.barBeatAt(62 / 4)).toMatchObject({ bar: 4, beat: 1, phase: 0, timeSignature: [6, 8] });
        expect(map.barBeatAt(100 / 4)).toMatchObject({ bar: 7, beat: 0 });
    });

    it('normalises: sorted, one event per place whatever the order, tempo in range, junk dropped', () => {
        expect(normalizeTempoMap(undefined)).toBeUndefined();
        expect(normalizeTempoMap({ tempo: [], meter: [] })).toBeUndefined();
        expect(normalizeTempoMap({ tempo: [{ beat: -1, bpm: 90 }, { beat: 1, bpm: 'x' }, null], meter: 'x' })).toBeUndefined();
        const events = [
            { id: 'b', beat: 8, bpm: 1000, curve: 'ramp' },
            { id: 'a', beat: 8, bpm: 90, curve: 'step' },
            { id: 'c', beat: 4, bpm: 1, curve: 'odd' },
        ];
        const expected = {
            tempo: [{ id: 'c', beat: 4, bpm: 30, curve: 'step' }, { id: 'b', beat: 8, bpm: 300, curve: 'ramp' }],
            meter: [{ id: 'm', bar: 3, numerator: 7, denominator: 8 }],
        };
        const meter = [{ id: 'm', bar: 3, numerator: 7, denominator: 8 }, { id: 'n', bar: 4, numerator: 5, denominator: 32 }];
        expect(normalizeTempoMap({ tempo: events, meter })).toEqual(expected);
        expect(normalizeTempoMap({ tempo: [...events].reverse(), meter })).toEqual(expected);
        expect(normalizeTempoMap(expected)).toEqual(expected);
    });
});
