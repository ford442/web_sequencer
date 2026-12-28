/**
 * Track Freezer Utility
 * Renders complex synth/drum patterns to simple audio buffers for CPU savings
 */
// @mode: bridge
// @migrate-target: assemblyscript
// @perf-bottleneck: Loop analysis in findLoopPoints scans entire buffer
// @future-plan: Move findLoopPoints and audioBufferToMono to WASM for large buffer processing

import type { MapTimingSource } from '@/arrangement/stepTiming';
import { log } from '@/utils/log';
import type { PartSequence, SynthParams, UnifiedAutomationLane } from '@/types';
import type { LaneTimeline } from '@/audio/automation/laneResolver';
import type { Stem303Renderer, Stem303Request } from '@/utils/stemExport303';
import type { Stem303PartReport } from '@/utils/stemExportTypes';
const initTrackFreezer = async () => {
    const m = await import('../wasm/trackFreezer.wasm?init');
    return m.default;
};
import { engineTelemetry } from '@/utils/engineTelemetry';
import type { PyodideLike } from '@/utils/pyodideBuffers';
import { resolveExportSampleRate, type SampleRatePref } from '@/utils/audioContextPolicy';
import { createOfflineBuffer, createOfflineContext } from '@/audio/offline/createOfflineContext';
import {
    renderThroughOfflineGraph,
    type CompiledOfflineGraph,
    type OfflineGraphRenderResult,
} from '@/audio/offline/compileOfflineGraph';
import type { AudioGraphConfig } from '@/audio/graph/types';

import type { TrackFreezerWasmExports } from '../shared/rt/assemblyScriptExports';
// WASM Module Loader
interface WasmExports extends TrackFreezerWasmExports {
    memory: WebAssembly.Memory;
    __new: (size: number, classId: number) => number;
    __pin: (ptr: number) => number;
    __unpin: (ptr: number) => void;
    __collect: () => void;
}

let wasmInstance: WasmExports | null = null;

// Allow external injection for testing
export const setWasmInstance = (instance: WasmExports) => {
    wasmInstance = instance;
};

const loadWasm = async () => {
    if (wasmInstance) return;
    try {
        const initFn = await initTrackFreezer();
        const instance = await initFn({
            env: {
                abort: () => console.error("WASM Abort")
            }
        });
        wasmInstance = instance.exports as unknown as WasmExports;
        try { engineTelemetry.registerResolution('trackFreezer','wasm','loaded'); } catch { /* noop */ }
    } catch (e) {
        try { engineTelemetry.registerResolution('trackFreezer','js','failed to load wasm: ' + String(e)); } catch { /* noop */ }
        console.warn("Failed to load trackFreezer.wasm, using JS fallback", e);
    }
};

// Initialize WASM in background
if (typeof window !== 'undefined') {
    void loadWasm();
}

export interface FreezeOptions {
    bpm: number;
    /** Defaults to the user sample-rate policy (#1136 / #1233). */
    sampleRate?: number;
    /** Policy to resolve when `sampleRate` is omitted. */
    sampleRatePref?: SampleRatePref;
    /** `AudioContext.sampleRate` of the running engine, for the `native` pref. */
    liveSampleRate?: number | null;
}

/** Rate a freeze renders at: explicit, else the live policy. */
function freezeSampleRate(options: FreezeOptions): number {
    return options.sampleRate ?? resolveExportSampleRate(options.sampleRatePref, options.liveSampleRate);
}

type PyodideResultProxy = {
    toJs: (opts: { array_buffer_type: 'float32' }) => Float32Array;
    destroy: () => void;
};

function callPyodideFreeze(
    pyodide: PyodideLike,
    functionName: string,
    ...args: unknown[]
): Float32Array {
    const freezeFunc = pyodide.globals.get(functionName);
    const pyResult = freezeFunc(...args) as PyodideResultProxy;
    const audioData = pyResult.toJs({ array_buffer_type: 'float32' });
    pyResult.destroy();
    return audioData;
}

/**
 * Freezes a synth track using Python's offline rendering
 */
export const freezeSynthTrack = (
    pyodide: PyodideLike,
    sequence: PartSequence,
    params: SynthParams,
    options: FreezeOptions
): Promise<AudioBuffer> =>
    // A promise, not a sync function: a missing Pyodide or a Python error rejects.
    new Promise((resolve) => resolve(renderSynthFreeze(pyodide, sequence, params, options)));

const renderSynthFreeze = (
    pyodide: PyodideLike,
    sequence: PartSequence,
    params: SynthParams,
    options: FreezeOptions
): AudioBuffer => {
    if (!pyodide) throw new Error('Pyodide not initialized');

    const sampleRate = freezeSampleRate(options);

    // Prepare params for Python
    const pythonParams = {
        bpm: options.bpm,
        waveform: params.waveform,
        filterCutoff: params.filterCutoff,
        filterResonance: params.filterResonance,
        attack: params.attack,
        decay: params.decay,
        sustain: params.sustain,
        release: params.release,
        volume: params.volume,
    };

    // Call Python freezer
    const audioData = callPyodideFreeze(
        pyodide,
        'freeze_synth_track',
        JSON.stringify(sequence.steps),
        JSON.stringify(pythonParams),
    );

    // Create AudioBuffer from result
    const buffer = createOfflineBuffer({ channels: 1, length: audioData.length, sampleRate });
    buffer.getChannelData(0).set(audioData);

    return buffer;
};

/**
 * Freezes a track using Web Audio's OfflineAudioContext.
 *
 * Bare context: the caller owns the whole graph, so nothing of the live patch
 * is applied. Use {@link freezeThroughPatch} when the freeze has to sound like
 * what the user is monitoring.
 */
export const freezeWithOfflineContext = async (
    setupCallback: (ctx: OfflineAudioContext) => void,
    durationSeconds: number,
    sampleRate: number = resolveExportSampleRate(),
): Promise<AudioBuffer> => {
    const offlineCtx = createOfflineContext({ channels: 2, durationSeconds, sampleRate });

    // Let user build their audio graph
    setupCallback(offlineCtx);

    // Render
    log.debug('Rendering audio offline...');
    const renderedBuffer = await offlineCtx.startRendering();
    log.debug('Render complete:', renderedBuffer.duration, 'seconds');

    return renderedBuffer;
};

/**
 * The track being frozen, when it can be a 303 part (SYNTH A / SYNTH B on
 * `303-saw` / `303-sqr`, BASS 2). What the stem export hands
 * `createStem303Renderer`, minus its generic-synth thunk: that is `schedule`.
 */
export interface FreezePart303 extends Omit<Stem303Request, 'generic'> {
    tempo: number;
    /** The song's tempo map, when its tempo changes (#1828). */
    mapTiming?: MapTimingSource;
    /** The song's lanes and their timeline: the ones the stem renderer resolves. */
    lanes: readonly UnifiedAutomationLane[];
    laneTimeline: LaneTimeline;
    signal?: AbortSignal;
}

/** The master FX input wired straight to the output, at unity. */
const DRY_PATCH: AudioGraphConfig = {
    id: 'freeze-dry',
    name: 'Freeze (dry)',
    nodes: [
        { id: 'input', factory: 'gain', role: 'masterFxInput', config: { gain: 1 } },
        { id: 'destination', factory: 'destination' },
    ],
    edges: [{ from: 'input', to: 'destination' }],
};

export interface FreezeThroughPatchOptions extends Omit<FreezeOptions, 'bpm'> {
    durationSeconds: number;
    /**
     * `live-patch` (default) prints the master FX and loudness stage into the
     * freeze. `dry` leaves them out: for a freeze that plays back through the
     * live master, which would otherwise be applied twice.
     */
    masterChain?: 'live-patch' | 'dry';
    /**
     * Schedule the sources; `input` is the live patch's master FX entry. For a
     * 303 part (`part303`) this runs only when the part keeps the generic synth.
     */
    schedule: (compiled: CompiledOfflineGraph) => void | Promise<void>;
    /**
     * Set when the track may be a 303 part: it then renders through the voice
     * it selected (`model303`), exactly as its stem does, and `schedule` is the
     * generic synth the stem route falls back to. Leave unset (or pass a part
     * that is not a 303) and `schedule` is the whole freeze, as before.
     */
    part303?: FreezePart303;
}

export interface FreezeThroughPatchResult extends OfflineGraphRenderResult {
    /** One row if `part303` was a 303 part with notes: the voice it rendered through, or why not. Empty otherwise. */
    voices303: Stem303PartReport[];
    /** The lanes a part that rendered through its 303 voice played, by lane target (`mergeRoutedAutomation`). */
    automation303: Stem303Renderer['automation'];
}

/**
 * Play a 303 part through the stem route and feed the result to the master FX
 * entry, or — where the stem route falls back (note FX, microtiming, ratchets,
 * an unsupported stage, a failed render) or the part is no 303 — hand the
 * graph to `schedule`, the generic synth.
 */
async function schedule303Part(
    compiled: CompiledOfflineGraph,
    part: FreezePart303,
    schedule: FreezeThroughPatchOptions['schedule'],
): Promise<Pick<FreezeThroughPatchResult, 'voices303' | 'automation303'>> {
    // Lazy: the 303 offline engines stay out of a freeze that has no 303 part.
    const { createStem303Renderer } = await import('@/utils/stemExport303');
    const { context } = compiled;
    const { tempo, mapTiming, lanes, laneTimeline, signal, ...request } = part;
    const renderer = createStem303Renderer({ tempo, mapTiming, sampleRate: context.sampleRate, signal, lanes, laneTimeline });
    let generic = false;
    const stem = await renderer.render({
        ...request,
        generic: () => {
            generic = true;
            return Promise.resolve(createOfflineBuffer({ channels: 1, length: 1, sampleRate: context.sampleRate }));
        },
    });
    if (generic) {
        await schedule(compiled);
    } else {
        const source = context.createBufferSource();
        source.buffer = stem;
        source.connect(compiled.input);
        source.start(0);
    }
    return { voices303: renderer.reports, automation303: renderer.automation };
}

/**
 * Freeze a track through the live patch bay (#1233).
 *
 * This is the freeze consumer of `compileOfflineGraph`: the same compiler,
 * patch, sample-rate policy and master loudness stage the stem export and the
 * AI preview use, so a frozen track and a bounced stem cannot drift apart. The
 * returned report says which WAM2 inserts were rendered and which were bypassed
 * as offline-unsupported.
 *
 * A 303 part (`part303`) is rendered by `createStem303Renderer`, the stem
 * export's route: the engine of its `model303`, the stem's knob mapping, rests,
 * slides, lengths, lanes and drive. `voices303` says which voice sounded, or why
 * the part kept the generic synth (`schedule`). Non-303 tracks never touch it.
 */
export const freezeThroughPatch = async (
    options: FreezeThroughPatchOptions,
): Promise<FreezeThroughPatchResult> => {
    const { durationSeconds, schedule, part303, masterChain, ...freezeOptions } = options;
    let routed: Pick<FreezeThroughPatchResult, 'voices303' | 'automation303'> = { voices303: [], automation303: new Map() };
    const rendered = await renderThroughOfflineGraph({
        durationSeconds,
        schedule: part303
            ? async (compiled) => { routed = await schedule303Part(compiled, part303, schedule); }
            : schedule,
        sampleRate: freezeOptions.sampleRate,
        sampleRatePref: freezeOptions.sampleRatePref,
        liveSampleRate: freezeOptions.liveSampleRate ?? null,
        ...(masterChain === 'dry' ? { patch: DRY_PATCH, wam2: null, loudness: { enabled: false } } : {}),
    });
    return { ...rendered, ...routed };
};

/**
 * Converts an AudioBuffer to mono Float32Array (for loading into SustainProcessor)
 */
export const audioBufferToMono = (buffer: AudioBuffer): Float32Array => {
    if (buffer.numberOfChannels === 1) {
        return buffer.getChannelData(0);
    }

    // Attempt WASM optimization (Only supports standard Stereo -> Mono mix)
    if (wasmInstance && buffer.numberOfChannels === 2) {
        let leftPtr = 0;
        let rightPtr = 0;
        let outPtr = 0;

        try {
            const length = buffer.length;
            const leftData = buffer.getChannelData(0);
            const rightData = buffer.getChannelData(1);

            // Allocate and Pin to prevent GC during subsequent allocations
            leftPtr = wasmInstance.__new(length * 4, 0);
            wasmInstance.__pin(leftPtr);

            rightPtr = wasmInstance.__new(length * 4, 0);
            wasmInstance.__pin(rightPtr);

            outPtr = wasmInstance.__new(length * 4, 0);
            wasmInstance.__pin(outPtr);

            // Copy data to WASM
            const wasmMemoryBuffer = wasmInstance.memory.buffer;
            new Float32Array(wasmMemoryBuffer, leftPtr, length).set(leftData);
            new Float32Array(wasmMemoryBuffer, rightPtr, length).set(rightData);

            // Exec
            wasmInstance.mixToMono(leftPtr, rightPtr, outPtr, length);

            // Copy back
            const result = new Float32Array(length);
            result.set(new Float32Array(wasmMemoryBuffer, outPtr, length));

            return result;
        } catch (e) {
            console.warn("WASM audioBufferToMono failed, falling back to JS", e);
            // Fallthrough to JS
        } finally {
            // Clean up memory
            if (leftPtr) wasmInstance.__unpin(leftPtr);
            if (rightPtr) wasmInstance.__unpin(rightPtr);
            if (outPtr) wasmInstance.__unpin(outPtr);
        }
    }

    // Mix down to mono (JS Fallback)
    const mono = new Float32Array(buffer.length);
    const numChannels = buffer.numberOfChannels;

    for (let ch = 0; ch < numChannels; ch++) {
        const channelData = buffer.getChannelData(ch);
        for (let i = 0; i < buffer.length; i++) {
            mono[i] += channelData[i] / numChannels;
        }
    }

    return mono;
};

/**
 * Finds optimal loop points in an audio buffer
 * Uses zero-crossing detection for clean loops
 */
export const findLoopPoints = (
    buffer: Float32Array,
    minLoopLength: number = 4410 // ~100ms at 44.1kHz
): { start: number, end: number } => {
    // Attempt WASM optimization
    if (wasmInstance) {
        let bufferPtr = 0;
        try {
            const length = buffer.length;

            // Allocate & Pin
            bufferPtr = wasmInstance.__new(length * 4, 0);
            wasmInstance.__pin(bufferPtr);

            // Copy
            new Float32Array(wasmInstance.memory.buffer, bufferPtr, length).set(buffer);

            // Exec
            const packedResult = wasmInstance.findLoopPoints(bufferPtr, length, minLoopLength);

            // Unpack u64
            const start = Number((packedResult >> 32n) & 0xFFFFFFFFn);
            const end = Number(packedResult & 0xFFFFFFFFn);

            return { start, end };
        } catch (e) {
            console.warn("WASM findLoopPoints failed, falling back to JS", e);
        } finally {
            // Clean up
            if (bufferPtr) wasmInstance.__unpin(bufferPtr);
        }
    }

    /* --- OLD LOGIC (PRESERVED / ACTIVE FALLBACK) --- */
    const length = buffer.length;

    // Find a zero-crossing near the start (after ~10ms to avoid attack transient)
    const searchStart = Math.min(441, length - minLoopLength); // 10ms at 44.1kHz
    let loopStart = searchStart;

    for (let i = searchStart; i < length / 2; i++) {
        if (buffer[i] >= 0 && buffer[i - 1] < 0) {
            loopStart = i;
            break;
        }
    }

    // Find a zero-crossing near the end
    let loopEnd = length - 1;
    for (let i = length - 1; i > loopStart + minLoopLength; i--) {
        if (buffer[i] >= 0 && buffer[i - 1] < 0) {
            loopEnd = i;
            break;
        }
    }

    return { start: loopStart, end: loopEnd };
};
