/**
 * Process-wide handles on the post-filter distortion stages the audio engine built
 * (#1663), one slot per staged `DistortionSource`, so `Voice` and the offline bounce
 * can ask for the one a note selected without a ref threaded through the engine (same
 * pattern as `filterStages`). `none` has no stage: the voice's filter output feeds its
 * envelope directly.
 */

import type { StagedDistortionSource } from './backends/distortionSource';
import type { DistortionStage } from './DistortionStage';

const stages = new Map<StagedDistortionSource, DistortionStage>();

export function setDistortionStage(source: StagedDistortionSource, stage: DistortionStage | null): void {
    if (stage) stages.set(source, stage);
    else stages.delete(source);
}

export function getDistortionStage(source: StagedDistortionSource): DistortionStage | null {
    return stages.get(source) ?? null;
}
