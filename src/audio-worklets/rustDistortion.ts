/**
 * Contract shared by the "Rust distortion" worklet (`rust-distortion-processor.ts`)
 * and its main-thread bridge (`src/engines/RustDistortion.ts`), #1663.
 *
 * The DSP is the `rdst_*` half of rust-audio/src/lib.rs — a drive-controlled
 * soft-clip waveshaper, `f32x4` in the shipped path — in the *same*
 * `public/rust_osc.wasm` the `rust-*` oscillator and the Rust filter run from (one
 * build, one artifact, one release gate). A distortion node is just another
 * instance of that module that never calls `rosc_render`: one per synth voice
 * that selected `distortionSource: 'rust'`, whatever oscillator engine and filter
 * source feed it.
 *
 * It computes the same curve and gain law as the WASM OSC distortion
 * (`wamDistortion.ts`), so the two knobs, their ranges and the node's AudioParams
 * are shared. Imported on both sides of the port: types, constants and pure
 * functions only.
 */

import {
    distortionSettingsChanged,
    type WamDistortionSettings,
} from './wamDistortion';
import {
    RUST_OSC_DISTORTION_EXPORTS,
    type RustOscDistortionExports,
    type RustOscKernelExports,
} from '../shared/rt/rustOscExports';

export { distortionSettingsChanged };

export const RUST_DISTORTION_PROCESSOR = 'rust-distortion-processor';

/** The module's ABI version: the distortion shares `rust_osc.wasm` with the oscillator (tools/check_rust_osc_module.mjs). */
export const RUST_DISTORTION_ABI_VERSION = 4;

/**
 * The `rustOsc.requiredDistortion` exports of emscripten/wasm_export_manifest.json, plus what
 * the worklet needs of the oscillator half (module identity, capacity, the SIMD flag
 * reported in `ready`). Signatures are generated from rust-audio/src/lib.rs, where
 * `rdst_process` is the shipped f32x4 path and `rdst_process_scalar` its parity reference.
 */
export interface RustDistortionExports
    extends RustOscDistortionExports,
        Pick<RustOscKernelExports, 'rosc_abi_version' | 'rosc_max_frames' | 'rosc_simd'> {
    memory: WebAssembly.Memory;
}

/** `rustOsc.requiredDistortion` in emscripten/wasm_export_manifest.json. */
export const RUST_DISTORTION_REQUIRED_EXPORTS = RUST_OSC_DISTORTION_EXPORTS;

/** Exports the worklet calls besides the distortion's own (module identity + capacity). */
const RUST_DISTORTION_SHARED_EXPORTS = ['rosc_abi_version', 'rosc_max_frames', 'rosc_simd'] as const;

export interface RustDistortionProcessorOptions {
    module: WebAssembly.Module;
}

export type RustDistortionOutMessage =
    | { type: 'ready'; simd: boolean; maxFrames: number }
    | { type: 'error'; reason: string };

export type RustDistortionInMessage = { type: 'dispose' };

export function hasRustDistortionApi(exports: unknown): exports is RustDistortionExports {
    if (!exports || typeof exports !== 'object') return false;
    const x = exports as Record<string, unknown>;
    return x.memory instanceof WebAssembly.Memory
        && [...RUST_DISTORTION_SHARED_EXPORTS, ...RUST_DISTORTION_REQUIRED_EXPORTS]
            .every((name) => typeof x[name] === 'function');
}

export type RustDistortionSettings = WamDistortionSettings;
