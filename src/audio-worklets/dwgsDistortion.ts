/**
 * Contract shared by the "DWGS distortion" worklet (`dwgs-distortion-processor.ts`)
 * and its main-thread bridge (`src/engines/DwgsDistortion.ts`), #1663.
 *
 * The DSP is the `ddst_*` half of dwgs-audio/src/lib.rs — a biased diode-pair
 * saturation with a DC blocker, the Korg-style analog stage Hyphon puts after the
 * DWGS waves — in the *same* `public/dwgs_osc.wasm` the `dwgs-*` oscillator and the
 * DWGS filter run from (one build, one artifact, one release gate). A distortion
 * node is just another instance of that module that never calls `dwgs_init` /
 * `dwgs_render`: one per synth voice that selected `distortionSource: 'dwgs'`,
 * whatever oscillator engine and filter source feed it.
 *
 * Unlike the WASM OSC and Rust distortions (one symmetric soft clip), this one is
 * meant to sound different: its off-centre diode curve adds even harmonics. The
 * two knobs, their ranges and the node's AudioParams are the same, so the bridge
 * treats every distortion stage alike. The kernel's DC blocker needs the rate, so
 * `ddst_configure` takes it (the processor passes `sampleRate`, a bounce its own).
 *
 * Imported on both sides of the port: types, constants and pure functions only.
 */

import { DWGS_OSC_ABI_VERSION } from './dwgsOsc';
import {
    distortionSettingsChanged,
    type WamDistortionSettings,
} from './wamDistortion';

export { distortionSettingsChanged };

export const DWGS_DISTORTION_PROCESSOR = 'dwgs-distortion-processor';

/** The module's ABI version: the distortion shares `dwgs_osc.wasm` with the oscillator (tools/check_dwgs_osc_module.mjs). */
export const DWGS_DISTORTION_ABI_VERSION = DWGS_OSC_ABI_VERSION;

/** The `dwgsOsc.requiredDistortion` exports of emscripten/wasm_export_manifest.json, plus what the worklet needs of the oscillator half. */
export interface DwgsDistortionExports {
    memory: WebAssembly.Memory;
    dwgs_abi_version(): number;
    dwgs_max_frames(): number;
    ddst_buf_ptr(): number;
    /** 1 on success; 0 (keeping the last settings) for a non-finite value or a rate outside 8-768 kHz. Drive / mix are clamped to 0-1. */
    ddst_configure(sampleRate: number, drive: number, mix: number): number;
    ddst_reset(): void;
    ddst_process(frames: number): number;
}

/** `dwgsOsc.requiredDistortion` in emscripten/wasm_export_manifest.json. */
export const DWGS_DISTORTION_REQUIRED_EXPORTS = [
    'ddst_buf_ptr',
    'ddst_configure',
    'ddst_reset',
    'ddst_process',
] as const satisfies readonly (keyof DwgsDistortionExports)[];

/** Exports the worklet calls besides the distortion's own (module identity + capacity). */
const DWGS_DISTORTION_SHARED_EXPORTS = ['dwgs_abi_version', 'dwgs_max_frames'] as const;

export interface DwgsDistortionProcessorOptions {
    module: WebAssembly.Module;
}

export type DwgsDistortionOutMessage =
    | { type: 'ready'; maxFrames: number }
    | { type: 'error'; reason: string };

export type DwgsDistortionInMessage = { type: 'dispose' };

export function hasDwgsDistortionApi(exports: unknown): exports is DwgsDistortionExports {
    if (!exports || typeof exports !== 'object') return false;
    const x = exports as Record<string, unknown>;
    return x.memory instanceof WebAssembly.Memory
        && [...DWGS_DISTORTION_SHARED_EXPORTS, ...DWGS_DISTORTION_REQUIRED_EXPORTS]
            .every((name) => typeof x[name] === 'function');
}

/**
 * Instantiate `module` (no imports) as a distortion: check the ABI, but do NOT
 * `dwgs_init` — a distortion never renders, so it never evaluates the recipes.
 * Throws with a reason the caller reports.
 */
export function instantiateDwgsDistortion(module: WebAssembly.Module): DwgsDistortionExports {
    const exports = new WebAssembly.Instance(module, {}).exports;
    if (!hasDwgsDistortionApi(exports)) throw new Error('dwgs_osc.wasm is missing ddst_* exports');
    const abi = exports.dwgs_abi_version();
    if (abi !== DWGS_DISTORTION_ABI_VERSION) {
        throw new Error(`dwgs_osc.wasm ABI ${abi}, worklet expects ${DWGS_DISTORTION_ABI_VERSION}`);
    }
    return exports;
}

export type DwgsDistortionSettings = WamDistortionSettings;
