// One voice's table distortion (#1663): a native `WaveShaperNode` on a pre-baked
// transfer curve, in parallel with a dry gain.
//
// Shared by the two table sources — the WebGPU one (`WebGpuDistortion`, curves baked on
// the GPU) and the Pyodide one (`PyodideDistortion`, curves rendered by SciPy). What a
// source adds is *where the curves come from*; playing one is the same for both, and
// nothing here runs per sample (the table is the shaper node's own lookup).

import { distortionKnobs, type DistortionKnobs } from './backends/distortionSource';
import { gpuDistortionCurveIndex } from './backends/gpuDistortion';
import type { DistortionNode } from './distortionStages';

/** A curve, as `WaveShaperNode.curve` takes it (never a view of a SharedArrayBuffer). */
export type DistortionCurve = Float32Array<ArrayBuffer>;

/** What a node needs of the source that baked its curves. */
export interface DistortionCurveBank {
    /** The baked curve for drive step `index` (a view, never a copy), or null when there is no bank. */
    curveAt(index: number): DistortionCurve | null;
}

export class TableDistortionNode implements DistortionNode {
    readonly input: GainNode;
    readonly output: GainNode;
    private readonly shaper: WaveShaperNode;
    private readonly dry: GainNode;
    private readonly wet: GainNode;
    private readonly owner: DistortionCurveBank;
    private curveIndex = -1;
    private disposed = false;

    constructor(owner: DistortionCurveBank, context: BaseAudioContext) {
        this.owner = owner;
        this.input = context.createGain();
        this.output = context.createGain();
        this.shaper = context.createWaveShaper();
        this.dry = context.createGain();
        this.wet = context.createGain();
        // 'none': no oversampling latency to put the wet path out of step with the dry one,
        // and the lookup is the one a bounce reproduces. (The wasm distortions do not oversample either.)
        this.shaper.oversample = 'none';
        this.input.connect(this.shaper);
        this.shaper.connect(this.wet);
        this.wet.connect(this.output);
        this.input.connect(this.dry);
        this.dry.connect(this.output);
    }

    get alive(): boolean {
        return !this.disposed;
    }

    /** The baked curve for the drive (only when it changed), and the two mix gains at `when`. */
    set(when: number, knobs: DistortionKnobs): void {
        const { drive, mix } = distortionKnobs({ distortionDrive: knobs.drive, distortionMix: knobs.mix });
        const index = gpuDistortionCurveIndex(drive);
        if (index !== this.curveIndex) {
            const table = this.owner.curveAt(index);
            if (table) {
                this.shaper.curve = table;
                this.curveIndex = index;
            }
        }
        this.dry.gain.setValueAtTime(1 - mix, when);
        this.wet.gain.setValueAtTime(mix, when);
    }

    /** Take the voice out of the graph; a node is cheap, so there is no pool to hand it back to. */
    release(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (const node of [this.input, this.shaper, this.dry, this.wet, this.output]) {
            try {
                node.disconnect();
            } catch {
                /* not connected */
            }
        }
    }
}
