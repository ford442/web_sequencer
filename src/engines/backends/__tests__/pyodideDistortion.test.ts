// The Pyodide distortion's math (#1663): the f64 mirror the Python is held to, and what
// makes it a different distortion from the WebGPU table's. The Python itself runs on real
// SciPy in `src/pyodide/__tests__/distortionEngine.test.ts`.

import { describe, expect, it } from 'vitest';
import {
    ERF_UNIT_SLOPE,
    PYODIDE_DISTORTION_MAX_GAIN,
    erf,
    pyodideDistortionCurve,
    pyodideDistortionGain,
    pyodideDistortionShape,
} from '../pyodideDistortion';
import {
    GPU_DISTORTION_MAX_GAIN,
    GPU_DISTORTION_TABLE_SIZE,
    gpuDistortionBankProblem,
    gpuDistortionShape,
    readDistortionTable,
} from '../gpuDistortion';

describe('erf (the mirror of scipy.special.erf)', () => {
    // Reference values from CPython's math.erf (correctly rounded).
    const reference: Array<[number, number]> = [
        [0, 0],
        [0.1, 0.1124629160182849],
        [0.5, 0.5204998778130465],
        [1, 0.8427007929497149],
        [1.5, 0.9661051464753108],
        [2, 0.9953222650189527],
        [2.4999, 0.9995928300996666],
        [2.5, 0.999593047982555],
        [3, 0.9999779095030014],
        [4, 0.9999999845827421],
        [5, 0.9999999999984626],
    ];

    it('matches the reference to ~1e-15 on both sides of the series / continued-fraction seam', () => {
        for (const [x, want] of reference) {
            expect(erf(x), `erf(${x})`).toBeCloseTo(want, 14);
            expect(erf(-x), `erf(-${x})`).toBeCloseTo(-want, 14);
        }
    });

    it('is continuous across the seam at 2.5 and saturates at ±1', () => {
        // erf's own slope there is 2/√π · e^−6.25 ≈ 2.2e-3, so ±1e-9 apart is 4.4e-12 of real change; a seam error would be far larger.
        expect(Math.abs(erf(2.5 - 1e-9) - erf(2.5 + 1e-9))).toBeLessThan(5e-12);
        expect(erf(6)).toBe(1);
        expect(erf(-40)).toBe(-1);
        expect(erf(Infinity)).toBe(1);
        expect(Number.isNaN(erf(NaN))).toBe(true);
    });
});

describe('the curve', () => {
    it('uses the other distortions\' gain law', () => {
        expect(PYODIDE_DISTORTION_MAX_GAIN).toBe(GPU_DISTORTION_MAX_GAIN);
        expect(pyodideDistortionGain(0)).toBe(1);
        expect(pyodideDistortionGain(1)).toBe(24);
    });

    it('is erf(k g x) / erf(k g), and the argument scale gives erf a slope of g at the origin', () => {
        const drive = 0.37;
        const g = pyodideDistortionGain(drive);
        for (const x of [-0.8, -0.1, 0.02, 0.3, 0.9]) {
            expect(pyodideDistortionShape(x, drive)).toBeCloseTo(erf(ERF_UNIT_SLOPE * g * x) / erf(ERF_UNIT_SLOPE * g), 14);
        }
        const h = 1e-6;
        const slope = (erf(ERF_UNIT_SLOPE * g * h) - erf(-ERF_UNIT_SLOPE * g * h)) / (2 * h);
        expect(slope).toBeCloseTo(g, 6);
    });

    it('leaves at full scale for a full-scale input, at every drive, and is silent for silence', () => {
        for (let d = 0; d <= 1.0001; d += 0.05) {
            expect(pyodideDistortionShape(1, d)).toBeCloseTo(1, 12);
            expect(pyodideDistortionShape(-1, d)).toBeCloseTo(-1, 12);
            expect(pyodideDistortionShape(0, d)).toBe(0);
        }
    });

    it('is odd-symmetric (no DC) and monotonic, so it adds odd harmonics only and never folds back', () => {
        for (const drive of [0, 0.4, 1]) {
            const curve = pyodideDistortionCurve(drive);
            const n = curve.length;
            let last = -Infinity;
            for (let i = 0; i < n; i++) {
                expect(curve[i] + curve[n - 1 - i]).toBeCloseTo(0, 6);
                expect(curve[i]).toBeGreaterThanOrEqual(last);
                last = curve[i];
            }
            expect(curve[(n - 1) / 2]).toBe(0);
        }
    });

    it('is a table the WaveShaperNode can read: the table lookup tracks the formula to the table\'s resolution', () => {
        const curve = pyodideDistortionCurve(0.5);
        for (const x of [-0.97, -0.4, 0.013, 0.5, 0.88]) {
            expect(readDistortionTable(curve, x)).toBeCloseTo(pyodideDistortionShape(x, 0.5), 3);
        }
    });

    it('is its own character: a tighter knee than the WebGPU table\'s — more of the signal is linear, then it folds in harder', () => {
        // At the same drive the erf holds its slope near 0 and then flattens faster than
        // sin(pi/2 tanh): below the knee it is the smaller of the two, past it the larger.
        const drive = 0.5;
        const a = (x: number) => pyodideDistortionShape(x, drive);
        const b = (x: number) => gpuDistortionShape(x, drive);
        expect(Math.abs(a(0.02) - b(0.02))).toBeGreaterThan(1e-4);
        // The distance to the rail shrinks faster for the erf: its tail is a Gaussian, not an exponential.
        expect(1 - a(0.5)).toBeLessThan(1 - b(0.5));
        expect(1 - a(0.35)).toBeLessThan(1 - b(0.35));
    });

    it('has the size the WaveShaperNode table needs: odd, so x = 0 is a sample', () => {
        expect(pyodideDistortionCurve(0.4)).toHaveLength(GPU_DISTORTION_TABLE_SIZE);
        expect(GPU_DISTORTION_TABLE_SIZE % 2).toBe(1);
    });
});

describe('the bank validator, shared with the GPU table', () => {
    it('names who baked the bank', () => {
        expect(gpuDistortionBankProblem(new Float32Array(10), 'Python')).toContain('the Python bank has 10 samples');
        expect(gpuDistortionBankProblem(new Float32Array(10))).toContain('the GPU bank has 10 samples');
    });
});
