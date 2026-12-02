// @mode: typescript
// The WebGPU distortion's WGSL (#1663), as a pure function of its table geometry.
// `WebGpuDistortion` owns the device, buffers and readback; this file owns what runs
// on them, so the shader can be read and scanned without a GPU (the reserved-word
// test in `WebGpuDistortion.test.ts`).

import { GPU_DISTORTION_MAX_GAIN } from './backends/gpuDistortion';

/**
 * One invocation writes one sample of one curve: `global_id.x` is the table index,
 * `global_id.y` the curve (drive step). A whole bank — every drive step — is one
 * dispatch and one readback.
 *
 *     curve c has drive d = c / steps,   g = 1 + d · (MAX_GAIN − 1)
 *     x = −1 + 2 i / (size − 1)
 *     table[c][i] = sin(π/2 · tanh(g x)) / sin(π/2 · tanh(g))
 *
 * `gpuDistortion.ts` is the f64 mirror of exactly this, and `tools/measure_gpu_distortion.mjs`
 * holds the two together on a real adapter (the shader's own `sin`, below, is why they agree
 * to ~3e-7 and not the ~2e-4 the driver's `sin` is allowed).
 */
export function distortionShader(): string {
    return `
const HALF_PI: f32 = 1.5707963267948966;
const MAX_GAIN: f32 = ${GPU_DISTORTION_MAX_GAIN.toFixed(1)};

struct Params {
    // Samples per curve.
    tableSize: u32,
    // Curves in the bank.
    curveCount: u32,
    // Drive steps: curve c is baked for drive c / driveSteps.
    driveSteps: u32,
    unused: u32,
}

// The built-in sin is only as exact as the driver makes it: WGSL allows an absolute
// error of 2^-11 (a software adapter measures ~2e-4, 74 dB down but not nothing). The
// angle here is always in [0, pi/2] (tanh is in [0, 1)), where the odd Taylor series to
// a^13 is good to ~6e-8, so the bake does not depend on the driver's sin.
fn exact_sin(angle: f32) -> f32 {
    let a = abs(angle);
    let a2 = a * a;
    let series = a * (1.0 + a2 * (-1.0 / 6.0 + a2 * (1.0 / 120.0 + a2 * (-1.0 / 5040.0
        + a2 * (1.0 / 362880.0 + a2 * (-1.0 / 39916800.0 + a2 * (1.0 / 6227020800.0)))))));
    return select(-series, series, angle >= 0.0);
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> bank: array<f32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    let c = id.y;
    if (i >= params.tableSize || c >= params.curveCount) {
        return;
    }
    let drive = f32(c) / f32(params.driveSteps);
    let gain = 1.0 + drive * (MAX_GAIN - 1.0);
    let x = -1.0 + 2.0 * f32(i) / f32(params.tableSize - 1u);
    let norm = exact_sin(HALF_PI * tanh(gain));
    bank[c * params.tableSize + i] = exact_sin(HALF_PI * tanh(gain * x)) / norm;
}
`;
}
