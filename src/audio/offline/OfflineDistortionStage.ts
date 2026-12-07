// The distortions, offline (#1663): the "JS", "WASM OSC", "Rust", "C++", "DWGS", "WebGPU" and "Pyodide" sources.
//
// Live, a note whose part selects `distortionSource: 'wam'`, `'rust'`, `'cpp'` or `'dwgs'` runs through
// one AudioWorkletNode of that kernel, between the filter and the envelope
// (`VoiceDistortion`). A bounce has no node of the live context to borrow, so it runs
// the *same* compiled module here, on the calling thread, the way the processor does:
// one private instance per note, 128-frame render quanta, the knobs configured once
// (they do not move within a bounced note), the first quantum primed at its target. So
// the bounce of a note is the live note's distortion output bit for bit (given the same
// input) — for every source. (The DWGS kernel's DC blocker depends on the rate, so
// its kernel is configured at the bounce's rate, as the live one is at the context's. The
// C++ kernel has no state that depends on the rate, and a bounce runs whichever build of the
// module the live stage does — the SIMD one or its bit-identical scalar twin.)
//
// The "WebGPU" and "Pyodide" sources have no module: their kernel is the baked table the
// live `WaveShaperNode` plays, read with the interpolation that node uses. A bounce can
// wait for the GPU bake or the Python runtime (the realtime path never does), so it asks
// that to finish first.
//
// The "JS" source is the same kind of table (a `tanh` curve, computed on the spot), and
// it is the terminal fallback: anything another source cannot do is reported once
// (console, telemetry, degradation store) and the note renders through the JS curve
// instead, as the live voice does. Only if even that cannot run does the note render
// undistorted, said out loud.

import type { SynthParams } from '@/types/synth';
import { getDistortionStage, getGpuDistortion, getNativeDistortion, getPyodideDistortion } from '@/engines/distortionStages';
import {
    DISTORTION_SOURCE_LABELS,
    FALLBACK_DISTORTION_SOURCE,
    distortionFallbackCategory,
    distortionKnobs,
    distortionSourceIssueId,
    isTableDistortionSource,
    resolveDistortionSource,
    type ActiveDistortionSource,
    type StagedDistortionSource,
    type TableDistortionSource,
} from '@/engines/backends/distortionSource';
import { mixDistortion, readDistortionTable } from '@/engines/backends/gpuDistortion';
import { logDistortionSourceFallback } from '@/utils/engineTelemetry';
import { WAM_FILTER_ABI_VERSION } from '@/audio-worklets/wamFilter';
import { hasWamDistortionApi } from '@/audio-worklets/wamDistortion';
import { RUST_DISTORTION_ABI_VERSION, hasRustDistortionApi } from '@/audio-worklets/rustDistortion';
import { instantiateDwgsDistortion } from '@/audio-worklets/dwgsDistortion';
import { instantiateCppDistortion } from '@/audio-worklets/cppDistortion';
import { RENDER_QUANTUM } from './OfflineFilterStage';

/** One instance of the distortion kernel. */
export interface OfflineDistortionKernel {
    readonly maxFrames: number;
    /** `configureDistortion(drive, mix)` / `rdst_configure(drive, mix)` / `cdst_configure(drive, mix)` / `ddst_configure(rate, drive, mix)`; false when refused. */
    configure(drive: number, mix: number): boolean;
    /** Shape `frames` samples of `input` from `offset` into `output`. */
    process(input: Float32Array, output: Float32Array, offset: number, frames: number): void;
}

/**
 * Instantiate `module` as `source`'s distortion, with the checks its processor makes.
 * `sampleRate` is the bounce's rate (only the DWGS kernel uses it). Throws with the reason.
 */
export function createDistortionKernel(
    module: WebAssembly.Module,
    source: StagedDistortionSource = 'wam',
    sampleRate = 48000,
): OfflineDistortionKernel {
    switch (source) {
        case 'rust': return createRustDistortionKernel(module);
        case 'cpp': return createCppDistortionKernel(module);
        case 'dwgs': return createDwgsDistortionKernel(module, sampleRate);
        default: return createWamDistortionKernel(module);
    }
}

/**
 * A baked table (the GPU's or Python's) as a kernel: `tableForDrive` picks the curve a drive selects,
 * and each sample is read the way a `WaveShaperNode` (oversample 'none') reads it, then
 * mixed with the dry sample as the live dry / wet gains do. No state, so no priming.
 */
export function createTableDistortionKernel(tableForDrive: (drive: number) => Float32Array | null): OfflineDistortionKernel {
    let table: Float32Array | null = null;
    let mix = 1;
    return {
        maxFrames: RENDER_QUANTUM,
        configure(drive, nextMix) {
            const next = tableForDrive(drive);
            if (!next) return false;
            table = next;
            mix = nextMix;
            return true;
        },
        process(input, output, offset, frames) {
            const t = table;
            for (let i = offset; i < offset + frames; i++) {
                const x = input[i];
                // A stray NaN must not poison the signal path (the wasm kernels zero it too).
                const dry = Number.isFinite(x) ? x : 0;
                output[i] = t ? mixDistortion(dry, readDistortionTable(t, dry), mix) : dry;
            }
        },
    };
}

/** `dwgs-distortion-processor.ts`'s kernel setup: the `ddst_*` exports, shaped in place, configured at `sampleRate`. */
function createDwgsDistortionKernel(module: WebAssembly.Module, sampleRate: number): OfflineDistortionKernel {
    const x = instantiateDwgsDistortion(module);
    if (x.ddst_configure(sampleRate, 0.4, 1) !== 1) throw new Error(`ddst_configure refused the rate ${sampleRate}`);
    x.ddst_reset();
    const maxFrames = x.dwgs_max_frames();
    const buf = new Float32Array(x.memory.buffer, x.ddst_buf_ptr(), maxFrames);
    return {
        maxFrames,
        configure: (drive, mix) => x.ddst_configure(sampleRate, drive, mix) === 1,
        process(input, output, offset, frames) {
            buf.set(input.subarray(offset, offset + frames));
            const done = x.ddst_process(frames);
            output.set(buf.subarray(0, done), offset);
        },
    };
}

/** `cpp-distortion-processor.ts`'s kernel setup: the `cdst_*` exports, shaped in place in one buffer. */
function createCppDistortionKernel(module: WebAssembly.Module): OfflineDistortionKernel {
    const x = instantiateCppDistortion(module);
    if (x.cdst_configure(0.4, 1) !== 1) throw new Error('cdst_configure refused its defaults');
    x.cdst_reset();
    const maxFrames = x.cosc_max_frames();
    const buf = new Float32Array(x.memory.buffer, x.cdst_buf_ptr(), maxFrames);
    return {
        maxFrames,
        configure: (drive, mix) => x.cdst_configure(drive, mix) === 1,
        process(input, output, offset, frames) {
            buf.set(input.subarray(offset, offset + frames));
            const done = x.cdst_process(frames);
            output.set(buf.subarray(0, done), offset);
        },
    };
}

/** `rust-distortion-processor.ts`'s kernel setup: the `rdst_*` exports, shaped in place in one buffer. */
function createRustDistortionKernel(module: WebAssembly.Module): OfflineDistortionKernel {
    const x = new WebAssembly.Instance(module, {}).exports;
    if (!hasRustDistortionApi(x)) throw new Error('rust_osc.wasm is missing rdst_* exports');
    const abi = x.rosc_abi_version();
    if (abi !== RUST_DISTORTION_ABI_VERSION) throw new Error(`rust_osc.wasm ABI ${abi}, expected ${RUST_DISTORTION_ABI_VERSION}`);
    const maxFrames = x.rosc_max_frames();
    const buf = new Float32Array(x.memory.buffer, x.rdst_buf_ptr(), maxFrames);
    return {
        maxFrames,
        configure: (drive, mix) => x.rdst_configure(drive, mix) === 1,
        process(input, output, offset, frames) {
            buf.set(input.subarray(offset, offset + frames));
            const done = x.rdst_process(frames);
            output.set(buf.subarray(0, done), offset);
        },
    };
}

/** `wam-distortion-processor.ts`'s kernel setup: `configureDistortion` / `processDistortion` over separate in and out buffers. */
function createWamDistortionKernel(module: WebAssembly.Module): OfflineDistortionKernel {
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

/**
 * Report that `source` could not run (once per reason), and give back what renders in
 * its place: the JS distortion's kernel, or null when this *is* the JS distortion (or
 * it cannot be made), so the note is undistorted.
 */
function fallback(source: ActiveDistortionSource, reason: string): OfflineDistortionKernel | null {
    const substitute = source === FALLBACK_DISTORTION_SOURCE ? null : nativeKernel();
    const key = `${source}:${reason}`;
    if (!reported.has(key)) {
        reported.add(key);
        logDistortionSourceFallback(
            DISTORTION_SOURCE_LABELS[source],
            `${reason} (offline render)`,
            distortionSourceIssueId(source),
            distortionFallbackCategory(source),
            substitute ? DISTORTION_SOURCE_LABELS[FALLBACK_DISTORTION_SOURCE] : null,
        );
    }
    return substitute;
}

/** The JS distortion's kernel: the `tanh` curve the live node plays. It needs nothing loaded. */
function nativeKernel(): OfflineDistortionKernel {
    const stage = getNativeDistortion();
    return createTableDistortionKernel((drive) => stage.tableForDrive(drive));
}

/** Test seam: forget which reasons were already reported. */
export function resetOfflineDistortionReportsForTests(): void {
    reported.clear();
}

/**
 * A fresh kernel for one bounced note when its part selects a distortion, else
 * null. When the source asked for cannot run (reported once) the JS distortion's
 * kernel is returned instead; null then only if that cannot be made either.
 * `sampleRate` is the bounce's rate.
 */
export async function acquireOfflineDistortionKernel(
    params: Pick<SynthParams, 'distortionSource'>,
    sampleRate = 48000,
): Promise<OfflineDistortionKernel | null> {
    const source = resolveDistortionSource(params.distortionSource);
    if (source === 'none') return null;
    if (source === FALLBACK_DISTORTION_SOURCE) return nativeKernel();
    if (isTableDistortionSource(source)) return acquireTableKernel(source);
    const stage = getDistortionStage(source);
    if (!stage) return fallback(source, 'audio engine not initialized');
    let loaded;
    try {
        loaded = await stage.loadOfflineModule();
    } catch (e) {
        return fallback(source, `module load threw: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!loaded.module) return fallback(source, loaded.reason ?? `${stage.spec.moduleName} unavailable`);
    try {
        return createDistortionKernel(loaded.module, source, sampleRate);
    } catch (e) {
        return fallback(source, e instanceof Error ? e.message : String(e));
    }
}

/** A baked table source's kernel: waits for the bake (the GPU's, or the Python runtime's), then reads its curves; the JS kernel (the substitution reported once) when it cannot provide them. */
async function acquireTableKernel(source: Exclude<TableDistortionSource, 'native'>): Promise<OfflineDistortionKernel | null> {
    const stage = source === 'pyodide' ? getPyodideDistortion() : getGpuDistortion();
    if (!stage) return fallback(source, 'audio engine not initialized');
    let reason: string | null;
    try {
        reason = await stage.whenReady();
    } catch (e) {
        reason = `the ${source === 'pyodide' ? 'Python' : 'GPU'} bake threw: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (reason) return fallback(source, reason);
    return createTableDistortionKernel((drive) => stage.tableForDrive(drive));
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
