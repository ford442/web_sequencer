/**
 * A voice's post-filter distortion stage (#1663).
 *
 * `Voice` owns the permanent graph: every filter's output joins `bus`, which feeds
 * the envelope gain (`out`) directly. This owns the one optional detour — `bus` →
 * the chosen source's waveshaper node (a wasm kernel's, or the GPU-baked table's)
 * → `out` — so choosing a distortion is a couple of `connect`s here,
 * independent of the oscillator and of the filter source.
 *
 * When the distortion was asked for and cannot run, the note plays undistorted and
 * says so — once per cause, in the degradation store — and the report is resolved
 * when it runs again. No silent substitution.
 */

import { engineDegradationStore } from '../stores/engineDegradationStore';
import { logDistortionSourceFallback, logDistortionSourceRecovered } from '../utils/engineTelemetry';
import type { SynthParams } from '../types';
import {
    DISTORTION_SOURCE_LABELS,
    distortionKnobs,
    distortionSourceIssueId,
    distortionFallbackCategory,
    resolveDistortionSource,
    type ActiveDistortionSource,
} from './backends/distortionSource';
import { getDistortionStage, getGpuDistortion, getPyodideDistortion, type DistortionNode, type DistortionStage } from './distortionStages';

/** The stage a source's notes are made by: a table source's own slot (`webgpu`, `pyodide`), else the wasm stage. */
function stageFor(source: ActiveDistortionSource): DistortionStage | null {
    if (source === 'webgpu') return getGpuDistortion();
    if (source === 'pyodide') return getPyodideDistortion();
    return getDistortionStage(source);
}

export class VoiceDistortion {
    /** Fallbacks already reported, by source and reason: once per cause, not per note. */
    private static reported = new Set<string>();

    private readonly context: BaseAudioContext;
    private readonly bus: AudioNode;
    private readonly out: AudioNode;
    /** The node this voice holds (one at a time), wired only while `routed`. */
    private node: DistortionNode | null = null;
    /** Whose stage `node` came from: a node is only reused for the source that made it. */
    private nodeSource: ActiveDistortionSource | null = null;
    private routed = false;

    constructor(context: BaseAudioContext, bus: AudioNode, out: AudioNode) {
        this.context = context;
        this.bus = bus;
        this.out = out;
        bus.connect(out); // the default path: no distortion
    }

    /** Wire and set the distortion this note's params ask for (or take it out). */
    apply(params: SynthParams, now: number): void {
        const requested = resolveDistortionSource(params.distortionSource);
        if (requested === 'none') {
            this.route(false);
            return;
        }
        // A part that switched source since the last note gives its old node back first.
        if (this.node && this.nodeSource !== requested) this.route(false);
        const stage = stageFor(requested);
        const reason = stage ? stage.unavailableReason(this.context) : 'audio engine not initialized';
        if (reason) {
            this.route(false);
            this.fallback(requested, reason);
            return;
        }
        if (!this.node) {
            this.node = stage!.acquire(this.context);
            if (!this.node) {
                this.route(false);
                this.fallback(requested, stage!.failure ?? 'could not create a distortion node');
                return;
            }
            this.nodeSource = requested;
        }
        this.works(requested);
        this.node.set(now, distortionKnobs(params));
        this.route(true);
    }

    /** An earlier fallback report for `source` is stale now that it works, and a later failure is news again. */
    private works(source: ActiveDistortionSource): void {
        const stale = [...VoiceDistortion.reported].filter((key) => key.startsWith(`${source}:`));
        if (stale.length === 0) return;
        for (const key of stale) VoiceDistortion.reported.delete(key);
        engineDegradationStore.resolve(distortionSourceIssueId(source));
        logDistortionSourceRecovered(DISTORTION_SOURCE_LABELS[source]);
    }

    private fallback(requested: ActiveDistortionSource, reason: string): void {
        const key = `${requested}:${reason}`;
        if (VoiceDistortion.reported.has(key)) return;
        VoiceDistortion.reported.add(key);
        logDistortionSourceFallback(
            DISTORTION_SOURCE_LABELS[requested],
            reason,
            distortionSourceIssueId(requested),
            distortionFallbackCategory(requested),
        );
    }

    /**
     * Point `bus` at `out` directly (`on` false) or through the held node (`on`
     * true); a node it does not use goes back to the pool.
     */
    private route(on: boolean): void {
        const node = this.node;
        const wantsNode = on && !!node;
        if (wantsNode === this.routed && (wantsNode || !node)) return;
        try {
            if (wantsNode) {
                this.bus.disconnect(this.out);
                this.bus.connect(node.input);
                node.output.connect(this.out);
            } else {
                if (this.routed && node) this.bus.disconnect(node.input);
                if (this.routed) this.bus.connect(this.out);
                if (node) {
                    node.release(); // disconnects its output too
                    this.node = null;
                    this.nodeSource = null;
                }
            }
            this.routed = wantsNode;
        } catch (e) {
            // A rewire that throws would leave the voice with no path to the envelope.
            console.error('[Voice] distortion rewire failed; playing without distortion', e);
            try { this.bus.disconnect(); } catch { /* nothing connected */ }
            this.bus.connect(this.out);
            if (this.node) {
                this.node.release();
                this.node = null;
                this.nodeSource = null;
            }
            this.routed = false;
        }
    }
}
