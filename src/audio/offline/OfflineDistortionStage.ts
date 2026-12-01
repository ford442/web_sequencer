// The "WASM OSC distortion", offline (#1663).
//
// Live, a note whose part selects `distortionSource: 'wam'` runs through one
// AudioWorkletNode of the kernel, between the filter and the envelope
// (`Voice.applyDistortion`). A bounce has no node of the live context to borrow, so
// it runs the *same* compiled module here, on the calling thread, the way the
// processor does: one private instance per note, 128-frame render quanta, the knobs
// configured once (they do not move within a bounced note), the first quantum primed
// at its target. So the bounce of a note is the live note's distortion output bit for
// bit (given the same input).
//
// Anything it cannot do returns null with the reason reported once (console,
// telemetry, degradation store): the note then renders undistorted, said out loud.

import type { SynthParams } from '@/types/synth';
import { getWamDistortion } from '@/engines/WamDistortion';
import {
    DISTORTION_SOURCE_LABELS,
    distortionKnobs,
    distortionSourceIssueId,
    resolveDistortionSource,
} from '@/engines/backends/distortionSource';
import { logDistortionSourceFallback } from '@/utils/engineTelemetry';
import { WAM_FILTER_ABI_VERSION } from '@/audio-worklets/wamFilter';
import { hasWamDistortionApi } from '@/audio-worklets/wamDistortion';
import { RENDER_QUANTUM } from './OfflineFilterStage';

/** One instance of the distortion kernel. */
export interface OfflineDistortionKernel {
    readonly maxFrames: number;
    /** `configureDistortion(drive, mix)`; false when refused. */
    configure(drive: number, mix: number): boolean;
    /** Shape `frames` samples of `input` from `offset` into `output`. */
    process(input: Float32Array, output: Float32Array, offset: number, frames: number): void;
}

/** Instantiate `module` as the distortion, with the checks its processor makes. Throws with the reason. */
export function createDistortionKernel(module: WebAssembly.Module): OfflineDistortionKernel {
    const x = new WebAssembly.Instance(module, {}).exports;
    if (!hasWamDistortionApi(x)) throw new Error('wamFilter.wasm is missing its distortion exports');
    const abi = x.abiVersion();
    if (abi !== WAM_FILTER_ABI_VERSION) throw new Error(`wamFilter.wasm ABI ${abi}, expected ${WAM_FILTER_ABI_VERSION}`);
    const maxFrames = x.maxFrames();
    const inBuf = new Float32Array(x.memory.buffer, x.inPtr(), maxFrames);
    const outBuf = new Float32Array(x.memory.buffer, x.outPtr(), maxFrames);
    return {
        maxFrames,
        configure: (drive, mix) => x.configureDistortion(drive, mix) === 1,
        process(input, output, offset, frames) {
            inBuf.set(input.subarray(offset, offset + frames));
            const done = x.processDistortion(frames);
            output.set(outBuf.subarray(0, done), offset);
        },
    };
}

/** Reasons already reported this session: a bounce renders per hit, so say each once. */
const reported = new Set<string>();

function fallback(reason: string): null {
    if (!reported.has(reason)) {
        reported.add(reason);
        logDistortionSourceFallback(
            DISTORTION_SOURCE_LABELS.wam,
            `${reason} (offline render)`,
            distortionSourceIssueId('wam'),
        );
    }
    return null;
}

/** Test seam: forget which reasons were already reported. */
export function resetOfflineDistortionReportsForTests(): void {
    reported.clear();
}

/**
 * A fresh kernel for one bounced note when its part selects the distortion, else
 * null — also null (reported once) when it was asked for and cannot run.
 */
export async function acquireOfflineDistortionKernel(
    params: Pick<SynthParams, 'distortionSource'>,
): Promise<OfflineDistortionKernel | null> {
    if (resolveDistortionSource(params.distortionSource) === 'none') return null;
    const stage = getWamDistortion();
    if (!stage) return fallback('audio engine not initialized');
    let loaded;
    try {
        loaded = await stage.loadOfflineModule();
    } catch (e) {
        return fallback(`module load threw: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!loaded.module) return fallback(loaded.reason ?? 'wamFilter.wasm unavailable');
    try {
        return createDistortionKernel(loaded.module);
    } catch (e) {
        return fallback(e instanceof Error ? e.message : String(e));
    }
}

/** Shape one bounced note's post-filter samples through `kernel`, as the live stage would. */
export function distortNoteOffline(opts: {
    kernel: OfflineDistortionKernel;
    samples: Float32Array;
    params: Pick<SynthParams, 'distortionDrive' | 'distortionMix'>;
}): Float32Array {
    const { kernel, samples, params } = opts;
    const { drive, mix } = distortionKnobs(params);
    const output = new Float32Array(samples.length);
    if (!kernel.configure(drive, mix)) return samples.slice(); // unreachable: knobs are clamped finite
    for (let at = 0; at < samples.length; at += RENDER_QUANTUM) {
        const n = Math.min(RENDER_QUANTUM, samples.length - at);
        for (let k = 0; k < n; k += kernel.maxFrames) {
            kernel.process(samples, output, at + k, Math.min(kernel.maxFrames, n - k));
        }
    }
    return output;
}
