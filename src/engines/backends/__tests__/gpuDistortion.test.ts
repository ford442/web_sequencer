// The WebGPU distortion's math (#1663): the curve the GPU is meant to bake, how a
// drive picks one, how a table is read and mixed, and what makes a bank unplayable.

import { describe, expect, it } from 'vitest';
import {
    GPU_DISTORTION_BANK_BYTES,
    GPU_DISTORTION_CURVE_COUNT,
    GPU_DISTORTION_DRIVE_STEPS,
    GPU_DISTORTION_MAX_GAIN,
    GPU_DISTORTION_TABLE_SIZE,
    gpuDistortionBankProblem,
    gpuDistortionCurve,
    gpuDistortionCurveIndex,
    gpuDistortionDriveOf,
    gpuDistortionGain,
    gpuDistortionInputAt,
    gpuDistortionShape,
    mixDistortion,
    readDistortionTable,
} from '../gpuDistortion';
import { mirrorBank } from '../../../test/helpers/gpuDistortionFixture';

const N = GPU_DISTORTION_TABLE_SIZE;
const DRIVES = [0, 0.1, 0.4, 0.75, 1];

describe('the curve', () => {
    it('a bank is 101 curves of 4097 f32 samples, ~1.6 MB', () => {
        expect(GPU_DISTORTION_CURVE_COUNT).toBe(GPU_DISTORTION_DRIVE_STEPS + 1);
        expect(N % 2).toBe(1); // the middle sample is x = 0
        expect(GPU_DISTORTION_BANK_BYTES).toBe(101 * 4097 * 4);
        expect(GPU_DISTORTION_BANK_BYTES).toBeLessThan(2 * 1024 * 1024);
    });

    it('uses the WASM OSC / Rust gain law: 1 at drive 0, +27.6 dB at drive 1', () => {
        expect(gpuDistortionGain(0)).toBe(1);
        expect(gpuDistortionGain(1)).toBe(GPU_DISTORTION_MAX_GAIN);
        expect(20 * Math.log10(GPU_DISTORTION_MAX_GAIN)).toBeCloseTo(27.6, 1);
    });

    it('a full-scale input leaves at full scale at every drive (drive thickens, it does not just raise the level)', () => {
        for (const d of DRIVES) {
            expect(gpuDistortionShape(1, d)).toBeCloseTo(1, 12);
            expect(gpuDistortionShape(-1, d)).toBeCloseTo(-1, 12);
        }
    });

    it('is odd-symmetric: silence in is silence out, and no DC for a symmetric input', () => {
        for (const d of DRIVES) {
            const curve = gpuDistortionCurve(d);
            expect(curve[(N - 1) / 2]).toBe(0);
            for (let i = 0; i < N; i++) expect(curve[i] + curve[N - 1 - i]).toBeCloseTo(0, 6);
        }
    });

    it('is monotonic and stays inside ±1', () => {
        for (const d of DRIVES) {
            const curve = gpuDistortionCurve(d);
            for (let i = 1; i < N; i++) expect(curve[i]).toBeGreaterThanOrEqual(curve[i - 1]);
            for (let i = 0; i < N; i++) expect(Math.abs(curve[i])).toBeLessThanOrEqual(1);
        }
    });

    it('more drive clips harder: a mid-level input comes out higher, then squares off', () => {
        const at = (d: number) => gpuDistortionShape(0.25, d);
        for (let i = 1; i < DRIVES.length; i++) expect(at(DRIVES[i])).toBeGreaterThan(at(DRIVES[i - 1]));
        expect(gpuDistortionShape(0.25, 1)).toBeGreaterThan(0.99);
    });

    it('takes the shoulder flat: the slope at full scale falls to zero at high drive, where tanh alone only approaches it', () => {
        const slope = (d: number) => {
            const c = gpuDistortionCurve(d);
            return (c[N - 1] - c[N - 2]) / (2 / (N - 1));
        };
        expect(slope(0)).toBeGreaterThan(0.2);
        expect(slope(1)).toBeLessThan(1e-3);
    });

    it('the sample index is the input: −1 at 0, 0 in the middle, +1 at the end', () => {
        expect(gpuDistortionInputAt(0)).toBe(-1);
        expect(gpuDistortionInputAt((N - 1) / 2)).toBe(0);
        expect(gpuDistortionInputAt(N - 1)).toBe(1);
    });
});

describe('the drive grid', () => {
    it('is the knob\'s own 0.01 step', () => {
        expect(gpuDistortionCurveIndex(0)).toBe(0);
        expect(gpuDistortionCurveIndex(1)).toBe(100);
        expect(gpuDistortionCurveIndex(0.4)).toBe(40);
        expect(gpuDistortionCurveIndex(0.404)).toBe(40);
        expect(gpuDistortionCurveIndex(0.406)).toBe(41);
        expect(gpuDistortionDriveOf(40)).toBe(0.4);
    });

    it('clamps, and a non-finite drive is the default knob position', () => {
        expect(gpuDistortionCurveIndex(7)).toBe(100);
        expect(gpuDistortionCurveIndex(-3)).toBe(0);
        expect(gpuDistortionCurveIndex(NaN)).toBe(40);
        expect(gpuDistortionCurveIndex(Infinity)).toBe(40);
    });
});

describe('reading a table the way a WaveShaperNode does', () => {
    const table = Float32Array.from([-1, -0.5, 0, 0.25, 1]);

    it('is exact on the grid and linear between', () => {
        expect(readDistortionTable(table, -1)).toBe(-1);
        expect(readDistortionTable(table, 0)).toBe(0);
        expect(readDistortionTable(table, 0.5)).toBeCloseTo(0.25, 12);
        expect(readDistortionTable(table, 0.75)).toBeCloseTo(0.625, 12);
        expect(readDistortionTable(table, -0.75)).toBeCloseTo(-0.75, 12);
    });

    it('clamps to the ends outside ±1, and a NaN is the low end, never an index', () => {
        expect(readDistortionTable(table, 5)).toBe(1);
        expect(readDistortionTable(table, -5)).toBe(-1);
        expect(readDistortionTable(table, NaN)).toBe(-1);
    });

    it('a full-resolution curve read at its own grid points returns the curve', () => {
        const curve = gpuDistortionCurve(0.5);
        for (const i of [0, 1, 1000, 2048, 3000, N - 1]) {
            expect(readDistortionTable(curve, gpuDistortionInputAt(i))).toBeCloseTo(curve[i], 6);
        }
    });
});

describe('mix', () => {
    it('MIX 0 is the dry sample and MIX 1 the table, exactly', () => {
        expect(mixDistortion(0.3, 0.9, 0)).toBe(0.3);
        expect(mixDistortion(0.3, 0.9, 1)).toBe(0.9);
        expect(mixDistortion(0.3, 0.9, 0.5)).toBeCloseTo(0.6, 12);
    });
});

describe('a bank that must not be played', () => {
    it('accepts the bank the shader is meant to write', () => {
        expect(gpuDistortionBankProblem(mirrorBank())).toBeNull();
    });

    it('rejects a wrong length, non-finite samples, samples outside ±1 and a bank of zeros', () => {
        expect(gpuDistortionBankProblem(new Float32Array(10))).toContain('expected');
        const nan = mirrorBank();
        nan[1234] = NaN;
        expect(gpuDistortionBankProblem(nan)).toContain('non-finite');
        const loud = mirrorBank();
        loud[2000] = 3;
        expect(gpuDistortionBankProblem(loud)).toContain('outside ±1');
        expect(gpuDistortionBankProblem(new Float32Array(GPU_DISTORTION_CURVE_COUNT * N))).toContain('full scale');
    });
});
