/**
 * Process-wide handles on the wasm distortion stages the audio engine built
 * (#1663), one slot per staged `DistortionSource`, so `Voice` can ask for the one a
 * note selected without a ref threaded through the engine (same pattern as
 * `filterStages.ts`). `none` has no stage: it is the voice's direct path.
 */

import type { StagedDistortionSource } from './backends/distortionSource';
import type { WasmDistortionStage } from './WamDistortion';

const stages = new Map<StagedDistortionSource, WasmDistortionStage>();

export function setDistortionStage(source: StagedDistortionSource, stage: WasmDistortionStage | null): void {
    if (stage) stages.set(source, stage);
    else stages.delete(source);
}

export function getDistortionStage(source: StagedDistortionSource): WasmDistortionStage | null {
    return stages.get(source) ?? null;
}
