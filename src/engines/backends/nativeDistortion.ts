/**
 * The native ("JS") distortion, as pure math (#1663).
 *
 * The terminal distortion: a plain graph-native `WaveShaperNode` playing a `tanh`
 * soft-clip curve, the way the "JS" filter is the voice's own `BiquadFilterNode`. It
 * needs no worklet, no wasm module, no GPU and no Python, so nothing it depends on can
 * be missing; every other distortion source falls back to it when it cannot run.
 *
 * The curve, for drive `d` and small-signal gain `g = 1 + d (MAX_GAIN − 1)` (the other
 * distortions' gain law):
 *
 *     wet(x) = tanh(g x) / tanh(g)
 *
 * Normalised so a full-scale input leaves at full scale at every drive (turning DRIVE up
 * thickens the sound, it does not just make it louder); odd-symmetric, so odd harmonics
 * only and no DC; monotonic. It is the exact `tanh` the WASM OSC / Rust kernels
 * approximate (their Padé [3/2] / `f32x4` forms), so falling back to it is the same
 * character of sound, not a different effect.
 *
 * The table has the shape the other table sources use (101 curves × 4097 samples, one per
 * 0.01 of DRIVE), so the node (`TableDistortionNode`), the bounce kernel and the
 * curve-index policy are shared; only where the curves come from differs — here they are
 * computed on first use, one curve at a time, because a curve is ~4 k `tanh`s.
 */

import { GPU_DISTORTION_MAX_GAIN, GPU_DISTORTION_TABLE_SIZE, gpuDistortionInputAt } from './gpuDistortion';

/** Gain at drive = 1: the other distortions' law (+27.6 dB into the shaper). */
export const NATIVE_DISTORTION_MAX_GAIN = GPU_DISTORTION_MAX_GAIN;

/** Gain into the shaper at `drive` (0-1). */
export function nativeDistortionGain(drive: number): number {
    return 1 + drive * (NATIVE_DISTORTION_MAX_GAIN - 1);
}

/** One wet sample, in f64. */
export function nativeDistortionShape(x: number, drive: number): number {
    const g = nativeDistortionGain(drive);
    return Math.tanh(g * x) / Math.tanh(g);
}

/** The whole curve for `drive`, f32: what the `WaveShaperNode` plays. */
export function nativeDistortionCurve(drive: number, size = GPU_DISTORTION_TABLE_SIZE): Float32Array<ArrayBuffer> {
    const out = new Float32Array(size);
    for (let i = 0; i < size; i++) out[i] = nativeDistortionShape(gpuDistortionInputAt(i, size), drive);
    return out;
}
