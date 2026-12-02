/**
 * Contract shared by the "C++ distortion" worklet (`cpp-distortion-processor.ts`)
 * and its main-thread bridge (`src/engines/CppDistortion.ts`), #1663.
 *
 * The DSP is the `cdst_*` half of emscripten/cpp_osc.cpp — a Padé [7/6] tanh
 * soft clip, exponential in drive and normalised to a full-scale swing, four
 * samples at a time on f32x4 where the build has WASM SIMD — in the *same*
 * `public/cpp_osc.wasm` the `cpp-*` oscillator and the C++ filter run from (one
 * build, one artifact, one release gate; `cpp_osc_scalar.wasm` is its same-output
 * twin for engines without SIMD). A distortion node is just another instance of
 * that module that never calls `cosc_init` / `cosc_render` / `cflt_*`: one per
 * synth voice that selected `distortionSource: 'cpp'`, whatever oscillator engine
 * and filter source feed it.
 *
 * It has no state beyond its two knobs, so — unlike the DWGS distortion's DC
 * blocker — nothing here depends on the sample rate: `cdst_configure` takes
 * only drive and mix. The two knobs, their ranges and the node's AudioParams are
 * the same as every other distortion stage, so the bridge treats them alike.
 *
 * Imported on both sides of the port: types, constants and pure functions only.
 */

import { CPP_OSC_EXPORTS } from '../shared/rt/cppOscExports';
import { CPP_OSC_ABI_VERSION, type CppOscInstance } from './cppOsc';
import {
    distortionSettingsChanged,
    type WamDistortionSettings,
} from './wamDistortion';

export { distortionSettingsChanged };

export const CPP_DISTORTION_PROCESSOR = 'cpp-distortion-processor';

/** The module's ABI version: the distortion shares `cpp_osc.wasm` with the oscillator (tools/check_cpp_osc_module.mjs). */
export const CPP_DISTORTION_ABI_VERSION = CPP_OSC_ABI_VERSION;

/** What the distortion worklet calls: the `cdst_*` exports plus module identity and capacity. */
export type CppDistortionExports = Pick<
    CppOscInstance,
    'memory' | '_initialize' | 'cosc_abi_version' | 'cosc_max_frames'
    | 'cdst_buf_ptr' | 'cdst_configure' | 'cdst_reset' | 'cdst_process'
>;

/** The distortion's half of the `cppOsc.required` exports in emscripten/wasm_export_manifest.json. */
export const CPP_DISTORTION_REQUIRED_EXPORTS = CPP_OSC_EXPORTS.filter(
    (name): name is Extract<typeof name, `cdst_${string}`> => name.startsWith('cdst_'),
);

/** Exports the worklet calls besides the distortion's own (module identity + capacity). */
const CPP_DISTORTION_SHARED_EXPORTS = ['cosc_abi_version', 'cosc_max_frames'] as const;

export interface CppDistortionProcessorOptions {
    module: WebAssembly.Module;
}

export type CppDistortionOutMessage =
    | { type: 'ready'; maxFrames: number }
    | { type: 'error'; reason: string };

export type CppDistortionInMessage = { type: 'dispose' };

export function hasCppDistortionApi(exports: unknown): exports is CppDistortionExports {
    if (!exports || typeof exports !== 'object') return false;
    const x = exports as Record<string, unknown>;
    return x.memory instanceof WebAssembly.Memory
        && [...CPP_DISTORTION_SHARED_EXPORTS, ...CPP_DISTORTION_REQUIRED_EXPORTS]
            .every((name) => typeof x[name] === 'function');
}

/**
 * Instantiate `module` (no imports) as a distortion: run the reactor initializer
 * and check the ABI, but do NOT `cosc_init` — a distortion never renders, so it
 * never builds the oscillator's residual tables. Throws with a reason the caller reports.
 */
export function instantiateCppDistortion(module: WebAssembly.Module): CppDistortionExports {
    const exports = new WebAssembly.Instance(module, {}).exports;
    if (!hasCppDistortionApi(exports)) throw new Error('cpp_osc.wasm is missing cdst_* exports');
    exports._initialize?.();
    const abi = exports.cosc_abi_version();
    if (abi !== CPP_DISTORTION_ABI_VERSION) {
        throw new Error(`cpp_osc.wasm ABI ${abi}, worklet expects ${CPP_DISTORTION_ABI_VERSION}`);
    }
    return exports;
}

export type CppDistortionSettings = WamDistortionSettings;
