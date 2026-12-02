/**
 * A voice's post-filter distortion stage (#1663).
 *
 * `Voice` owns the permanent graph: every filter's output joins `bus`, which feeds
 * the envelope gain (`out`) directly. This owns the one optional detour — `bus` →
 * the chosen source's waveshaper node (a wasm kernel's, or a table's)
 * → `out` — so choosing a distortion is a couple of `connect`s here,
 * independent of the oscillator and of the filter source.
 *
 * When the distortion was asked for and cannot run, the graph-native `native` ("JS")
 * distortion plays instead — it needs nothing that can be missing — and says so, once
 * per cause, in the degradation store; the report is resolved when the asked-for source
 * runs again. Only if `native` cannot run either (no `WaveShaperNode`) is the note
 * undistorted, said out loud the same way. No silent substitution.
 */

import { engineDegradationStore } from '../stores/engineDegradationStore';
import { logDistortionSourceFallback, logDistortionSourceRecovered } from '../utils/engineTelemetry';
import type { SynthParams } from '../types';
import {
    DISTORTION_SOURCE_LABELS,
    FALLBACK_DISTORTION_SOURCE,
    distortionKnobs,
    distortionSourceIssueId,
    distortionFallbackCategory,
    resolveDistortionSource,
    type ActiveDistortionSource,
} from './backends/distortionSource';
import { getDistortionStage, getGpuDistortion, getNativeDistortion, getPyodideDistortion, type DistortionNode, type DistortionStage } from './distortionStages';

/** The stage a source's notes are made by: the always-there native one, a table source's own slot (`webgpu`, `pyodide`), else the wasm stage. */
function stageFor(source: ActiveDistortionSource): DistortionStage | null {
    if (source === 'native') return getNativeDistortion();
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

    /**
     * Wire and set the distortion this note's params ask for (or take it out). A source
     * that cannot run is reported and the `native` ("JS") distortion stands in, so the
     * note is shaped rather than dry; only when `native` cannot run either is it undistorted.
     */
    apply(params: SynthParams, now: number): void {
        const requested = resolveDistortionSource(params.distortionSource);
        if (requested === 'none') {
            this.route(false);
            return;
        }
        const chain: ActiveDistortionSource[] = requested === FALLBACK_DISTORTION_SOURCE ? [requested] : [requested, FALLBACK_DISTORTION_SOURCE];
        for (const source of chain) {
            const substitute = chain[chain.indexOf(source) + 1] ?? null;
            const stage = stageFor(source);
            const reason = stage ? stage.unavailableReason(this.context) : 'audio engine not initialized';
            if (reason) {
                this.fallback(source, reason, substitute);
                continue;
            }
            // A node is only reused for the source that made it: a part that switched source since
            // the last note, or whose source came back (or just failed), gives its old node back first.
            if (this.node && this.nodeSource !== source) this.route(false);
            if (!this.node) {
                this.node = stage!.acquire(this.context);
                if (!this.node) {
                    this.fallback(source, stage!.failure ?? 'could not create a distortion node', substitute);
                    continue;
                }
                this.nodeSource = source;
            }
            this.works(source);
            this.node.set(now, distortionKnobs(params));
            this.route(true);
            return;
        }
        this.route(false);
    }

    /** An earlier fallback report for `source` is stale now that it works, and a later failure is news again. */
    private works(source: ActiveDistortionSource): void {
        const stale = [...VoiceDistortion.reported].filter((key) => key.startsWith(`${source}:`));
        if (stale.length === 0) return;
        for (const key of stale) VoiceDistortion.reported.delete(key);
        engineDegradationStore.resolve(distortionSourceIssueId(source));
        logDistortionSourceRecovered(DISTORTION_SOURCE_LABELS[source]);
    }

    /** `substitute` is the source that plays instead (null: none does, the note is dry). */
    private fallback(requested: ActiveDistortionSource, reason: string, substitute: ActiveDistortionSource | null): void {
        const key = `${requested}:${reason}`;
        if (VoiceDistortion.reported.has(key)) return;
        VoiceDistortion.reported.add(key);
        logDistortionSourceFallback(
            DISTORTION_SOURCE_LABELS[requested],
            reason,
            distortionSourceIssueId(requested),
            distortionFallbackCategory(requested),
            substitute ? DISTORTION_SOURCE_LABELS[substitute] : null,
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
