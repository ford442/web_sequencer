// The native ("JS") distortion (#1663): the terminal distortion source.
//
// A voice's node is the shared table node — `input → WaveShaperNode(curve) → wet gain →
// output` in parallel with a dry gain — whose curves are `tanh` soft clips
// (`backends/nativeDistortion.ts`). Nothing here can be missing or still loading: the
// curves are computed on the calling thread the first time a drive step is used (about
// 4 k `tanh`s, a fraction of a millisecond) and kept, there is no worklet, wasm module,
// GPU or runtime to wait for, and the stage exists without the audio engine having
// initialised. The one thing it needs is a context with `createWaveShaper`, which is
// the graph itself.
//
// That is what makes it the fallback: when the wasm, GPU or Python distortion a part
// asked for cannot run, `VoiceDistortion` and the offline bounce use this one (and say
// so), instead of playing undistorted.

import { gpuDistortionCurveIndex, GPU_DISTORTION_CURVE_COUNT, GPU_DISTORTION_DRIVE_STEPS, gpuDistortionDriveOf } from './backends/gpuDistortion';
import { nativeDistortionCurve } from './backends/nativeDistortion';
import type { DistortionStage } from './distortionStages';
import { TableDistortionNode, type DistortionCurve, type DistortionCurveBank } from './TableDistortionNode';

export class NativeDistortion implements DistortionStage, DistortionCurveBank {
    /** Curves computed so far, by drive step. */
    private readonly curves = new Array<DistortionCurve | undefined>(GPU_DISTORTION_CURVE_COUNT);
    /** Why the last node could not be made, or null. */
    failure: string | null = null;

    /** Always true: there is nothing to load. */
    readonly isReady = true;

    /** Nothing to wait for: a bounce reads the curves straight away. Null (ready). */
    whenReady(): Promise<string | null> {
        return Promise.resolve(null);
    }

    /** Null unless the context has no `WaveShaperNode` (then there is no graph to put a distortion in). */
    unavailableReason(context: BaseAudioContext): string | null {
        if (typeof context.createWaveShaper !== 'function') return 'WaveShaperNode is unavailable on this context';
        return null;
    }

    /** A node on `context` for one voice. */
    acquire(context: BaseAudioContext): TableDistortionNode | null {
        const reason = this.unavailableReason(context);
        if (reason) {
            this.failure = reason;
            return null;
        }
        try {
            const node = new TableDistortionNode(this, context);
            this.failure = null;
            return node;
        } catch (e) {
            this.failure = `WaveShaperNode creation failed: ${e instanceof Error ? e.message : String(e)}`;
            return null;
        }
    }

    /** The curve for drive step `index` (computed once, then the same array), clamped to the bank's ends. */
    curveAt(index: number): DistortionCurve {
        const i = Math.min(GPU_DISTORTION_DRIVE_STEPS, Math.max(0, Math.round(index)));
        return (this.curves[i] ??= nativeDistortionCurve(gpuDistortionDriveOf(i)));
    }

    /** The curve a `drive` knob value selects (what a bounce reads). */
    tableForDrive(drive: number): DistortionCurve {
        return this.curveAt(gpuDistortionCurveIndex(drive));
    }
}
