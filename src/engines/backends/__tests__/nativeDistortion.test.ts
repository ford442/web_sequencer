// The native ("JS") distortion's curve (#1663): wet(x) = tanh(g x) / tanh(g), g = 1 + 23 drive.

import { describe, expect, it } from 'vitest';
import {
    NATIVE_DISTORTION_MAX_GAIN,
    nativeDistortionCurve,
    nativeDistortionGain,
    nativeDistortionShape,
} from '../nativeDistortion';
import { GPU_DISTORTION_MAX_GAIN, GPU_DISTORTION_TABLE_SIZE, gpuDistortionBankProblem, GPU_DISTORTION_CURVE_COUNT, gpuDistortionDriveOf } from '../gpuDistortion';

const N = GPU_DISTORTION_TABLE_SIZE;

describe('the JS distortion curve', () => {
    it('uses the other distortions\' gain law: unity at drive 0, +27.6 dB at drive 1', () => {
        expect(NATIVE_DISTORTION_MAX_GAIN).toBe(GPU_DISTORTION_MAX_GAIN);
        expect(nativeDistortionGain(0)).toBe(1);
        expect(nativeDistortionGain(1)).toBe(24);
        expect(nativeDistortionGain(0.5)).toBeCloseTo(12.5, 12);
    });

    it('is tanh(g x) / tanh(g) in f64', () => {
        for (const drive of [0, 0.25, 0.4, 1]) {
            const g = nativeDistortionGain(drive);
            for (const x of [-1, -0.37, 0, 0.02, 0.6, 1]) {
                expect(nativeDistortionShape(x, drive)).toBeCloseTo(Math.tanh(g * x) / Math.tanh(g), 14);
            }
        }
    });

    it('sends full scale to full scale at every drive, so DRIVE thickens rather than just louders', () => {
        for (let k = 0; k <= 100; k++) {
            const drive = k / 100;
            expect(nativeDistortionShape(1, drive)).toBeCloseTo(1, 12);
            expect(nativeDistortionShape(-1, drive)).toBeCloseTo(-1, 12);
        }
    });

    it('is odd-symmetric (no DC, odd harmonics only) and silent for silence', () => {
        for (const drive of [0, 0.4, 1]) {
            expect(nativeDistortionShape(0, drive)).toBe(0);
            for (const x of [0.01, 0.1, 0.5, 0.9]) {
                expect(nativeDistortionShape(-x, drive) + nativeDistortionShape(x, drive)).toBe(0);
            }
        }
        const curve = nativeDistortionCurve(0.7);
        expect(curve[(N - 1) / 2]).toBe(0); // the table's middle sample is exactly x = 0
        for (let i = 0; i < N; i++) expect(curve[N - 1 - i] + curve[i]).toBe(0);
    });

    it('is monotonic, and saturates harder as drive rises', () => {
        for (const drive of [0, 0.3, 1]) {
            const curve = nativeDistortionCurve(drive);
            for (let i = 1; i < N; i++) expect(curve[i]).toBeGreaterThanOrEqual(curve[i - 1]);
        }
        // At x = 0.25 a harder drive is further into the rail.
        const at = (drive: number) => nativeDistortionShape(0.25, drive);
        expect(at(0.2)).toBeGreaterThan(at(0));
        expect(at(0.6)).toBeGreaterThan(at(0.2));
        expect(at(1)).toBeGreaterThan(at(0.6));
        expect(at(1)).toBeGreaterThan(0.99);
    });

    it('is an f32 table of the bank\'s size, finite and within ±1, ends at ∓1', () => {
        const curve = nativeDistortionCurve(0.4);
        expect(curve).toBeInstanceOf(Float32Array);
        expect(curve).toHaveLength(N);
        expect(curve[0]).toBeCloseTo(-1, 6);
        expect(curve[N - 1]).toBeCloseTo(1, 6);
        // Every curve of the full bank passes the same check the baked banks are held to.
        const bank = new Float32Array(GPU_DISTORTION_CURVE_COUNT * N);
        for (let c = 0; c < GPU_DISTORTION_CURVE_COUNT; c++) bank.set(nativeDistortionCurve(gpuDistortionDriveOf(c)), c * N);
        expect(gpuDistortionBankProblem(bank, 'JS')).toBeNull();
    });
});
