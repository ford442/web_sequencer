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

export { distortionSettingsChanged };

export const RUST_DISTORTION_PROCESSOR = 'rust-distortion-processor';

/** The module's ABI version: the distortion shares `rust_osc.wasm` with the oscillator (tools/check_rust_osc_module.mjs). */
export const RUST_DISTORTION_ABI_VERSION = 4;

/** The `rustOsc.requiredDistortion` exports of emscripten/wasm_export_manifest.json, plus what the worklet needs of the oscillator half. */
export interface RustDistortionExports {
    memory: WebAssembly.Memory;
    rosc_abi_version(): number;
    rosc_max_frames(): number;
    /** 1 when the module's distortion (and oscillator, filter) run the v128 path: reported in `ready`. */
    rosc_simd(): number;
    rdst_buf_ptr(): number;
    /** 1 on success; 0 (keeping the last knobs) for a non-finite argument. Both are clamped to 0-1. */
    rdst_configure(drive: number, mix: number): number;
    rdst_reset(): void;
    /** The shipped path: four samples at a time in f32x4 lanes, then a scalar tail. */
    rdst_process(frames: number): number;
    /** Same contract and result bits as `rdst_process`, scalar code: the parity reference (tests only). */
    rdst_process_scalar(frames: number): number;
}

/** `rustOsc.requiredDistortion` in emscripten/wasm_export_manifest.json. */
export const RUST_DISTORTION_REQUIRED_EXPORTS = [
    'rdst_buf_ptr',
    'rdst_configure',
    'rdst_reset',
    'rdst_process',
    'rdst_process_scalar',
] as const satisfies readonly (keyof RustDistortionExports)[];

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
