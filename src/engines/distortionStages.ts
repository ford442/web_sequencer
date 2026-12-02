/**
 * Process-wide handles on the distortion stages the audio engine built (#1663),
 * one slot per staged `DistortionSource`, so `Voice` can ask for the one a note
 * selected without a ref threaded through the engine (same pattern as
 * `filterStages.ts`). `none` has no stage: it is the voice's direct path. The wasm
 * sources are worklet stages (`WasmDistortionStage`); the table sources (`webgpu`,
 * `pyodide`) are baked curves, so each has a slot of its own, like the WebGPU and
 * Pyodide filters. The `native` ("JS") one is the exception: it needs nothing built at
 * engine start, so it is one process-wide instance that is always there.
 */

import type { DistortionKnobs, StagedDistortionSource } from './backends/distortionSource';
import type { WasmDistortionStage } from './WamDistortion';
import type { WebGpuDistortion } from './WebGpuDistortion';
import type { PyodideDistortion } from './PyodideDistortion';
import { NativeDistortion } from './NativeDistortion';

/** One voice's distortion, whichever source made it: wired between the filter bus and the envelope. */
export interface DistortionNode {
    readonly input: AudioNode;
    readonly output: AudioNode;
    /** Set the knobs from `when` on. */
    set(when: number, knobs: DistortionKnobs): void;
    /** Take it out of the graph (a pooled node goes back to its pool). */
    release(): void;
}

/** What `VoiceDistortion` needs of a source's stage. */
export interface DistortionStage {
    /** Why the last attempt failed, or null. */
    failure: string | null;
    /** Why `acquire(context)` would return null right now, or null when it would not. */
    unavailableReason(context: BaseAudioContext): string | null;
    acquire(context: BaseAudioContext): DistortionNode | null;
}

const stages = new Map<StagedDistortionSource, WasmDistortionStage>();

export function setDistortionStage(source: StagedDistortionSource, stage: WasmDistortionStage | null): void {
    if (stage) stages.set(source, stage);
    else stages.delete(source);
}

export function getDistortionStage(source: StagedDistortionSource): WasmDistortionStage | null {
    return stages.get(source) ?? null;
}

let gpuDistortion: WebGpuDistortion | null = null;

export function setGpuDistortion(distortion: WebGpuDistortion | null): void {
    gpuDistortion = distortion;
}

export function getGpuDistortion(): WebGpuDistortion | null {
    return gpuDistortion;
}

let pyodideDistortion: PyodideDistortion | null = null;

export function setPyodideDistortion(distortion: PyodideDistortion | null): void {
    pyodideDistortion = distortion;
}

export function getPyodideDistortion(): PyodideDistortion | null {
    return pyodideDistortion;
}

const nativeDistortion = new NativeDistortion();

/** The terminal distortion: always there (it needs no engine, module, GPU or runtime). */
export function getNativeDistortion(): NativeDistortion {
    return nativeDistortion;
}
