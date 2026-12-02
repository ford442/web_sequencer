/**
 * The Pyodide distortion, as pure math and policy (#1663).
 *
 * Python cannot be an audio-graph stage (it runs on the main thread; an
 * `AudioWorkletGlobalScope` has no CPython), so like the WebGPU distortion it is a
 * *table* source: `generate_distortion_bank()` in `hyphon_engine.py` renders a
 * waveshaper transfer curve for every step of the DRIVE knob with SciPy, and the
 * audio graph plays them through a native `WaveShaperNode` (`TableDistortionNode`,
 * shared with the WebGPU source). The bank has the WebGPU bank's shape — 101 curves
 * of 4097 samples, one per 0.01 of DRIVE, so the very same node, bounce kernel and
 * curve-index policy serve both; only the curve differs.
 *
 * The curve, for drive `d` and small-signal gain `g = 1 + d (MAX_GAIN − 1)` (the other
 * distortions' gain law), with `k = √π / 2` so that `erf(k·g·x)` has slope `g` at 0:
 *
 *     wet(x) = erf(k·g·x) / erf(k·g)         (`scipy.special.erf`)
 *
 * The Gaussian-CDF saturator: its tails fall off like `exp(−x²)`, so it holds the
 * linear region longer and then folds into the rails harder than `tanh` does — a
 * tighter, more "gated" knee than the WASM OSC / Rust soft clip, with the odd
 * harmonics only a symmetric curve has (no DC, so no blocker). Normalised so a
 * full-scale input leaves at full scale at every drive; monotonic.
 *
 * This module is the f64 mirror the Python is held to (`distortionEngine.test.ts`,
 * on real SciPy) plus the policy around the table; the table-reading and mixing
 * helpers are `gpuDistortion.ts`'s, the same for both table sources.
 */

import { GPU_DISTORTION_MAX_GAIN, GPU_DISTORTION_TABLE_SIZE, gpuDistortionInputAt } from './gpuDistortion';

/** Gain at drive = 1: the other distortions' law (+27.6 dB into the shaper). */
export const PYODIDE_DISTORTION_MAX_GAIN = GPU_DISTORTION_MAX_GAIN;

/** √π / 2: scales the argument so `erf`'s slope at 0 is the drive's small-signal gain. */
export const ERF_UNIT_SLOPE = Math.sqrt(Math.PI) / 2;

/** Gain into the shaper at `drive` (0-1). */
export function pyodideDistortionGain(drive: number): number {
    return 1 + drive * (PYODIDE_DISTORTION_MAX_GAIN - 1);
}

/**
 * The error function, in f64: the Maclaurin series where it converges without
 * cancelling, the Laplace continued fraction for `erfc` beyond. Good to ~1e-15, which
 * is what lets the mirror stand in for `scipy.special.erf` in tests.
 */
export function erf(x: number): number {
    if (Number.isNaN(x)) return NaN;
    const ax = Math.abs(x);
    if (ax >= 6) return Math.sign(x); // erfc(6) = 2e-17: below f64 resolution of 1
    let magnitude: number;
    if (ax < 2.5) {
        // erf(x) = 2/√π · Σ (−1)ⁿ x^(2n+1) / (n! (2n+1))
        let term = ax;
        let sum = ax;
        for (let n = 1; n < 80; n++) {
            term *= (-ax * ax) / n;
            const add = term / (2 * n + 1);
            sum += add;
            if (Math.abs(add) < 1e-18 * Math.abs(sum)) break;
        }
        magnitude = (2 / Math.sqrt(Math.PI)) * sum;
    } else {
        // erfc(x) = e^(−x²) / (√π · (x + (1/2)/(x + 1/(x + (3/2)/(x + 2/(x + …))))))
        let t = ax;
        for (let k = 80; k >= 1; k--) t = ax + k / 2 / t;
        magnitude = 1 - Math.exp(-ax * ax) / (Math.sqrt(Math.PI) * t);
    }
    return x < 0 ? -magnitude : magnitude;
}

/** One wet sample, in f64: what `generate_distortion_bank` computes. */
export function pyodideDistortionShape(x: number, drive: number): number {
    const g = pyodideDistortionGain(drive);
    return erf(ERF_UNIT_SLOPE * g * x) / erf(ERF_UNIT_SLOPE * g);
}

/** The whole curve for `drive`, f32: the CPU twin of one Python curve (tests, and the reference the bake is checked against). */
export function pyodideDistortionCurve(drive: number, size = GPU_DISTORTION_TABLE_SIZE): Float32Array {
    const out = new Float32Array(size);
    for (let i = 0; i < size; i++) out[i] = pyodideDistortionShape(gpuDistortionInputAt(i, size), drive);
    return out;
}
