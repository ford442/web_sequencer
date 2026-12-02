/**
 * The WebGPU distortion, as pure math (#1663).
 *
 * Like the WebGPU filter, it is a *table* source: a GPU cannot run inside an
 * `AudioWorklet` (no `navigator.gpu` there, and a `mapAsync` readback is
 * asynchronous), so it does what a GPU is good at — it renders the whole thing
 * ahead of time. The thing rendered is a waveshaper transfer curve, one for every
 * step of the DRIVE knob, in a single dispatch; the audio graph then plays it
 * through a native `WaveShaperNode` (which *is* a table lookup), and a bounce
 * reads the very same table.
 *
 * The curve, for drive `d` and gain `g = 1 + d (MAX_GAIN − 1)` (the WASM OSC /
 * Rust distortions' gain law):
 *
 *     wet(x) = sin(π/2 · tanh(g x)) / sin(π/2 · tanh(g))
 *
 * A soft clip with a rounder knee than `tanh` alone — the sine takes the shoulder
 * flat (zero slope at ±1) instead of asymptotically — normalised so a full-scale
 * input leaves at full scale at every drive (turning DRIVE up thickens the sound,
 * it does not just make it louder). Odd-symmetric, so odd harmonics only and no DC
 * (nothing here needs a blocker, unlike the DWGS diode), and monotonic.
 *
 * This module is the f64 mirror the tests hold the WGSL to (`WebGpuDistortionShader.ts`),
 * plus the policy around the table: how a drive maps to a curve, how a curve is
 * read, and how the wet / dry mix is applied.
 */

/** Gain at drive = 1: +27.6 dB into the shaper (the other distortions' law). */
export const GPU_DISTORTION_MAX_GAIN = 24;

/**
 * Samples per curve. Odd, so the table's middle sample is exactly x = 0 (a
 * `WaveShaperNode` maps its input −1…+1 onto `0…length−1`): silence in is silence
 * out, with no DC from a table that straddles zero.
 */
export const GPU_DISTORTION_TABLE_SIZE = 4097;

/**
 * The drive grid: curves are baked for drive = k / STEPS, k = 0…STEPS, which is the
 * UI knob's own 0.01 step. A drive between two steps takes the nearer curve.
 */
export const GPU_DISTORTION_DRIVE_STEPS = 100;

/** Curves in a bank. */
export const GPU_DISTORTION_CURVE_COUNT = GPU_DISTORTION_DRIVE_STEPS + 1;

/** Bytes of one baked bank (all curves, f32). */
export const GPU_DISTORTION_BANK_BYTES = GPU_DISTORTION_CURVE_COUNT * GPU_DISTORTION_TABLE_SIZE * 4;

/** The curve (0…STEPS) a drive knob value selects; a non-finite drive is the grid's middle-of-the-road default. */
export function gpuDistortionCurveIndex(drive: number): number {
    if (!Number.isFinite(drive)) return Math.round(0.4 * GPU_DISTORTION_DRIVE_STEPS);
    return Math.round(Math.min(1, Math.max(0, drive)) * GPU_DISTORTION_DRIVE_STEPS);
}

/** The drive a curve index was baked for. */
export function gpuDistortionDriveOf(index: number): number {
    return index / GPU_DISTORTION_DRIVE_STEPS;
}

/** Gain into the shaper at `drive` (0-1). */
export function gpuDistortionGain(drive: number): number {
    return 1 + drive * (GPU_DISTORTION_MAX_GAIN - 1);
}

/** The input a table sample stands for: −1 at index 0, +1 at the last. */
export function gpuDistortionInputAt(i: number, size = GPU_DISTORTION_TABLE_SIZE): number {
    return -1 + (2 * i) / (size - 1);
}

/** One wet sample, in f64: what the WGSL computes in f32. */
export function gpuDistortionShape(x: number, drive: number): number {
    const g = gpuDistortionGain(drive);
    const norm = Math.sin((Math.PI / 2) * Math.tanh(g));
    return Math.sin((Math.PI / 2) * Math.tanh(g * x)) / norm;
}

/** The whole curve for `drive`, in f64 then f32 — the CPU twin of one GPU curve (tests, and the reference the bake is checked against). */
export function gpuDistortionCurve(drive: number, size = GPU_DISTORTION_TABLE_SIZE): Float32Array {
    const out = new Float32Array(size);
    for (let i = 0; i < size; i++) out[i] = gpuDistortionShape(gpuDistortionInputAt(i, size), drive);
    return out;
}

/**
 * Read a curve the way a `WaveShaperNode` with `oversample = 'none'` does: the input
 * is mapped linearly onto the table, interpolated between the two nearest samples,
 * and clamps to the ends outside −1…+1.
 */
export function readDistortionTable(table: ArrayLike<number>, x: number): number {
    const last = table.length - 1;
    if (!(x > -1)) return table[0]; // also catches NaN: a stray NaN is the low end, never an index
    if (x >= 1) return table[last];
    const v = ((x + 1) / 2) * last;
    const k = Math.floor(v);
    const f = v - k;
    return (1 - f) * table[k] + f * table[k + 1];
}

/**
 * `out = (1 − mix) · dry + mix · wet`: the two gains the live node sums, so MIX 0 is the
 * dry signal and MIX 1 the table, exactly (the `dry + mix · (wet − dry)` form is not
 * exact at MIX 1 in floating point).
 */
export function mixDistortion(dry: number, wet: number, mix: number): number {
    return (1 - mix) * dry + mix * wet;
}

/**
 * Why a freshly read-back bank must not be played, or null. A device that lost its
 * shader or returned zeros would otherwise loop silence (or NaN) into the speakers:
 * every sample is finite and within ±1 (a hair of f32 slack), and each curve's ends
 * sit at ∓1 — the normalisation's whole point. `who` names what baked it in the
 * reason ("GPU", or "Python" for the Pyodide table source, which shares the bank's shape).
 */
export function gpuDistortionBankProblem(bank: Float32Array, who = 'GPU'): string | null {
    const size = GPU_DISTORTION_TABLE_SIZE;
    if (bank.length !== GPU_DISTORTION_CURVE_COUNT * size) {
        return `the ${who} bank has ${bank.length} samples, expected ${GPU_DISTORTION_CURVE_COUNT * size}`;
    }
    for (let i = 0; i < bank.length; i++) {
        const v = bank[i];
        if (!Number.isFinite(v)) return `the ${who} bank came back with non-finite samples`;
        if (Math.abs(v) > 1.001) return `the ${who} bank has a sample outside ±1 (${v})`;
    }
    for (let c = 0; c < GPU_DISTORTION_CURVE_COUNT; c++) {
        const lo = bank[c * size];
        const hi = bank[c * size + size - 1];
        if (Math.abs(lo + 1) > 0.01 || Math.abs(hi - 1) > 0.01) {
            return `the ${who} bank's curve ${c} does not reach full scale at its ends (${lo}, ${hi})`;
        }
    }
    return null;
}
