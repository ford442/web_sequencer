/**
 * Which waveshaper distorts a voice after its filter (#1663).
 *
 * A voice's distortion is chosen independently of its oscillator family and of its
 * filter source: `distortionSource` says whose DSP runs it (`none`; `native` — the graph-native
 * `WaveShaperNode` tanh soft clip, "JS", the terminal fallback every other source drops
 * back to; `wam` — the
 * AssemblyScript kernel's soft clip, "WASM OSC" in the UI; `rust` — the Rust
 * kernel's `f32x4` soft clip, "Rust"; `cpp` — the C++ kernel's SIMD tanh soft clip,
 * "C++"; `dwgs` — the DWGS kernel's biased
 * diode-pair saturation, "DWGS"; or `webgpu` — a transfer-curve table baked on the
 * GPU and played through a `WaveShaperNode`, "WebGPU"; or `pyodide` — the same kind of table,
 * rendered by SciPy's `erf` in the Python runtime, "Pyodide"), `distortionDrive` / `distortionMix` are its
 * two knobs. This module is the pure policy half (ids,
 * labels, validation, the one mapping the UI and the offline bounce share);
 * `Voice` owns the graph half.
 */

import type { DistortionSource, SynthParams } from '../../types/synth';

export const DISTORTION_SOURCES: readonly DistortionSource[] = ['none', 'native', 'wam', 'rust', 'cpp', 'dwgs', 'webgpu', 'pyodide'] as const;

/**
 * The table distortions: neither a GPU nor CPython can run in an AudioWorklet, so `webgpu`
 * and `pyodide` are not stages but baked curves (`WebGpuDistortion`, `PyodideDistortion`),
 * as the WebGPU and Pyodide filters are baked tables; `native` is the same kind of node
 * with a `tanh` curve computed on the spot (`NativeDistortion`). All play through the same node.
 */
export type TableDistortionSource = Extract<DistortionSource, 'native' | 'webgpu' | 'pyodide'>;

export function isTableDistortionSource(source: DistortionSource): source is TableDistortionSource {
    return source === 'native' || source === 'webgpu' || source === 'pyodide';
}

/**
 * The terminal fallback: the graph-native distortion, which needs nothing else to be
 * loaded. When any other source cannot run, the voice (and the bounce) use this one
 * instead of going undistorted — and say so. The distortion twin of the `native` filter.
 */
export const FALLBACK_DISTORTION_SOURCE = 'native' as const satisfies DistortionSource;

/** Every source that distorts (everything but `none`): a stage's or the table's. */
export type ActiveDistortionSource = Exclude<DistortionSource, 'none'>;

/** Sources that run in a wasm worklet stage (everything but `none` and the table source). */
export type StagedDistortionSource = Exclude<DistortionSource, 'none' | TableDistortionSource>;

export const DISTORTION_SOURCE_LABELS: Record<DistortionSource, string> = {
    none: 'Off',
    native: 'JS',
    wam: 'WASM OSC',
    rust: 'Rust',
    cpp: 'C++',
    dwgs: 'DWGS',
    webgpu: 'WebGPU',
    pyodide: 'Pyodide',
};

export const DISTORTION_SOURCE_DESCRIPTIONS: Record<DistortionSource, string> = {
    none: 'No distortion',
    native: 'The JS distortion: a graph-native Web Audio WaveShaperNode on a tanh soft-clip curve, applied after this part\'s oscillator and filter. Always available — the terminal fallback every other distortion source drops back to',
    wam: 'The AssemblyScript kernel\'s soft-clip waveshaper, applied after this part\'s oscillator and filter',
    rust: 'The Rust kernel\'s SIMD soft-clip waveshaper, applied after this part\'s oscillator and filter',
    cpp: 'The C++ kernel\'s SIMD tanh soft-clip waveshaper (a Padé [7/6] tanh with an exponential drive law, four samples at a time), applied after this part\'s oscillator and filter',
    dwgs: 'The DWGS kernel\'s diode-style saturation (asymmetric, so it adds even harmonics), applied after this part\'s oscillator and filter',
    webgpu: 'A waveshaper table baked on the GPU for this drive and played through the audio graph (a GPU cannot run inside the audio thread), applied after this part\'s oscillator and filter',
    pyodide: 'A SciPy erf (Gaussian-CDF) waveshaper table baked in the Python runtime, which loads on demand, and played through the audio graph (CPython cannot run inside the audio thread), applied after this part\'s oscillator and filter',
};

export const DEFAULT_DISTORTION_SOURCE: DistortionSource = 'none';
export const DEFAULT_DISTORTION_DRIVE = 0.4;
export const DEFAULT_DISTORTION_MIX = 1;

/**
 * Which subsystem a source's failure is filed under: the GPU table's is the GPU's; every
 * other source, the Python table included (the runtime is wasm, and the Python engine
 * reports its own load failure under `wasm` too), runs in wasm.
 */
export function distortionFallbackCategory(source: ActiveDistortionSource): 'wasm' | 'gpu' {
    return source === 'webgpu' ? 'gpu' : 'wasm';
}

/** Degradation-store id of "this distortion source could not run". */
export function distortionSourceIssueId(source: DistortionSource): string {
    return `distortion-source:${source}`;
}

const warned = new Set<string>();

/** `undefined` is the default (an old song); anything else unknown is reported, not hidden. */
export function resolveDistortionSource(value: unknown): DistortionSource {
    if (value === undefined || value === null) return DEFAULT_DISTORTION_SOURCE;
    if ((DISTORTION_SOURCES as readonly unknown[]).includes(value)) return value as DistortionSource;
    const key = typeof value === 'string' ? value : JSON.stringify(value);
    if (!warned.has(key)) {
        warned.add(key);
        console.warn(`[DistortionSource] unknown distortionSource ${JSON.stringify(value)}; using "${DEFAULT_DISTORTION_SOURCE}"`);
    }
    return DEFAULT_DISTORTION_SOURCE;
}

/** Test seam: forget which unknown values were already reported. */
export function resetDistortionSourceWarningsForTests(): void {
    warned.clear();
}

function unit(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

/** What a distortion node is set to: both knobs clamped to 0-1. */
export interface DistortionKnobs {
    drive: number;
    mix: number;
}

/** The drive / mix the kernel is given, clamped to 0-1 (a missing or non-finite knob is its default). */
export function distortionKnobs(
    params: Pick<SynthParams, 'distortionDrive' | 'distortionMix'>,
): DistortionKnobs {
    return {
        drive: unit(params.distortionDrive, DEFAULT_DISTORTION_DRIVE),
        mix: unit(params.distortionMix, DEFAULT_DISTORTION_MIX),
    };
}
