import { describe, expect, it } from 'vitest';
import { TapTempo } from '../tapTempo';

const tapAll = (tap: TapTempo, times: number[]) => times.map((t) => tap.tap(t));
const every = (ms: number, n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i * ms);

describe('TapTempo', () => {
    it('needs two taps', () => {
        expect(tapAll(new TapTempo(), [0, 500])).toEqual([null, 120]);
    });

    it('averages uneven taps', () => {
        const taps = every(500, 8).map((t, i) => t + (i % 2 ? 18 : -12));
        expect(Math.abs(tapAll(new TapTempo(), taps).at(-1)! - 120)).toBeLessThanOrEqual(2);
    });

    it('follows a new tempo from its second tap', () => {
        const tap = new TapTempo();
        tapAll(tap, every(500, 6));
        expect(tap.tap(2500 + 800)).toBe(75);
        expect(tap.tap(2500 + 1600)).toBe(75);
    });

    it('begins again after a pause', () => {
        const tap = new TapTempo();
        tapAll(tap, every(500, 4));
        expect(tap.tap(10_000)).toBeNull();
        expect(tap.tap(10_400)).toBe(150);
    });

    it('stays inside the tempo range', () => {
        expect(tapAll(new TapTempo(), every(50, 4)).at(-1)).toBe(300);
        expect(tapAll(new TapTempo(), every(2400, 3)).at(-1)).toBe(30);
    });
});
