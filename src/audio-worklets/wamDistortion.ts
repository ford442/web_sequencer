/**
 * Contract shared by the "WASM OSC distortion" worklet (`wam-distortion-processor.ts`)
 * and its main-thread bridge (`src/engines/WamDistortion.ts`), #1663.
 *
 * A soft-clip waveshaper (`assembly/distortion.ts`) that sits AFTER a voice's filter.
 * It is exported by the same module as the "WASM OSC filter" (`wamFilter.wasm`,
 * ABI 2) but runs on its own worklet node and its own instance, so a part can pick
 * it whatever oscillator and filter it uses. Types, constants and pure functions only.
 */

import type { WamFilterWasmExports } from '../shared/rt/assemblyScriptExports';
import type { WamFilterExports } from './wamFilter';

export const WAM_DISTORTION_PROCESSOR = 'wam-distortion-processor';

/** The distortion exports of `assembly/wamFilter.ts`, on top of the filter's (`WamFilterExports`). */
export interface WamDistortionExports
    extends WamFilterExports,
        Pick<WamFilterWasmExports, 'configureDistortion' | 'resetDistortion' | 'processDistortion'> {}

export const WAM_DISTORTION_REQUIRED_EXPORTS = [
    'abiVersion',
    'maxFrames',
    'inPtr',
    'outPtr',
    'configureDistortion',
    'resetDistortion',
    'processDistortion',
] as const satisfies readonly (keyof WamDistortionExports)[];

/** AudioParams of the node (`parameterDescriptors`), both k-rate: the kernel ramps across each block. */
export const WAM_DISTORTION_PARAMS = {
    /** 0-1: how hard the signal is pushed into the clipper. */
    drive: 'drive',
    /** 0-1: dry / shaped blend. */
    mix: 'mix',
} as const;

export interface WamDistortionProcessorOptions {
    module: WebAssembly.Module;
}

export type WamDistortionOutMessage =
    | { type: 'ready'; maxFrames: number; /** Reported by the Rust node (`rosc_simd()`); the AssemblyScript one has no such flag. */ simd?: boolean }
    | { type: 'error'; reason: string };

export type WamDistortionInMessage = { type: 'dispose' };

export function hasWamDistortionApi(exports: unknown): exports is WamDistortionExports {
    if (!exports || typeof exports !== 'object') return false;
    const x = exports as Record<string, unknown>;
    return x.memory instanceof WebAssembly.Memory
        && WAM_DISTORTION_REQUIRED_EXPORTS.every((name) => typeof x[name] === 'function');
}

export interface WamDistortionSettings {
    drive: number;
    mix: number;
}

/** True when `next` needs a `configureDistortion` call (once per block, not per sample). */
export function distortionSettingsChanged(prev: WamDistortionSettings | null, next: WamDistortionSettings): boolean {
    return !prev || prev.drive !== next.drive || prev.mix !== next.mix;
}
