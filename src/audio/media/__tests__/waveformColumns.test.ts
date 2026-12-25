import { describe, expect, it, vi } from 'vitest';
import { waveformColumns } from '../waveformColumns';

function buffer(data: Float32Array) {
    const getChannelData = vi.fn(() => data);
    return { length: data.length, getChannelData } as unknown as AudioBuffer & { getChannelData: typeof getChannelData };
}

/** What each column must show, read straight from the samples. */
function expected(data: Float32Array, columns: number): [number, number][] {
    const perColumn = data.length / columns;
    return Array.from({ length: columns }, (_, i) => {
        const span = data.subarray(Math.floor(i * perColumn), Math.max(Math.floor(i * perColumn) + 1, Math.ceil((i + 1) * perColumn)));
        return [Math.min(...span), Math.max(...span)];
    });
}

describe('waveformColumns', () => {
    it('spreads the whole sample over the columns when the two do not divide', () => {
        // 1000 frames over 300 columns: a step rounded up to 4 would run out at column 250.
        const data = Float32Array.from({ length: 1000 }, (_, i) => i / 1000);
        const out = waveformColumns(buffer(data), 300);
        expect(out[0]).toBe(0);
        expect(out[299 * 2 + 1]).toBeCloseTo(0.999, 5);
        expected(data, 300).forEach(([min, max], i) => {
            expect(out[i * 2]).toBeCloseTo(min, 6);
            expect(out[i * 2 + 1]).toBeCloseTo(max, 6);
        });
    });

    it('never shows a long sample quieter than it is, and reads it once', () => {
        const data = Float32Array.from({ length: 400_000 }, (_, i) => Math.sin(i / 97) * Math.sin(i / 60_000));
        const long = buffer(data);
        const out = waveformColumns(long, 300);
        expected(data, 300).forEach(([min, max], i) => {
            expect(out[i * 2]).toBeLessThanOrEqual(min + 1e-4);
            expect(out[i * 2 + 1]).toBeGreaterThanOrEqual(max - 1e-4);
        });
        waveformColumns(long, 200);
        expect(long.getChannelData).toHaveBeenCalledTimes(1);
    });

    it('is silent for an empty buffer, and repeats samples when there are more columns', () => {
        expect([...waveformColumns(buffer(new Float32Array(0)), 3)]).toEqual([0, 0, 0, 0, 0, 0]);
        const out = waveformColumns(buffer(Float32Array.of(0.25, -0.5)), 4);
        expect([...out]).toEqual([0.25, 0.25, 0.25, 0.25, -0.5, -0.5, -0.5, -0.5]);
    });
});
