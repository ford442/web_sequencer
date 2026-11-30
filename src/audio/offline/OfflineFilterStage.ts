// The wasm filter stages, offline (#1663, #1672, #1673, #1674).
//
// Live, a note whose part selects `filterSource: 'wam' | 'rust' | 'cpp' | 'dwgs'`
// runs through one AudioWorkletNode of that kernel, between the oscillator and the
// envelope (`Voice.applyFilter`). A bounce has no node of the live context to
// borrow, so it runs the *same* compiled module here, on the calling thread,
// exactly the way the filter processor does:
//
//   - one private instance per note, from rest (a voice's node is reset whenever its
//     source is disconnected, so each live note also starts from rest);
//   - 128-frame render quanta, the settings read once per quantum (k-rate), a
//     `configure` only when they change (`filterSettingsChanged`), a refused
//     configure keeping the last response, silence until the first configure;
//   - cutoff clamped to [20 Hz, sampleRate / 2.1] and the resonance knob mapped by
//     `kernelResonance`, as `Voice.applyFilter` schedules them.
//
// So the bounce of a note is the live note's filter output bit for bit (given the
// same input), which `offlineFilterStage.realWasm.test.ts` checks against each
// processor on the real binaries. Offline rendering is not the realtime path the
// worklet contract forbids on the main thread: it renders faster than realtime
// into a buffer, like the oscillator kernels' offline renders.
//
// Anything it cannot do returns null with the reason reported once (console,
// telemetry, degradation store), and the caller uses the native biquad with the
// same response — the documented fallback, never a silent one.

import type { FilterType, SynthParams } from '@/types/synth';
import { getFilterStage, type StagedFilterSource } from '@/engines/filterStages';
import {
    FILTER_SOURCE_LABELS,
    FILTER_TYPE_ID,
    STAGED_FILTER_SOURCES,
    filterSourceIssueId,
    kernelResonance,
    maxFilterCutoff,
} from '@/engines/backends/filterSource';
import { logFilterSourceFallback } from '@/utils/engineTelemetry';
import {
    WAM_FILTER_ABI_VERSION,
    filterSettingsChanged,
    hasWamFilterApi,
    type WamFilterSettings,
} from '@/audio-worklets/wamFilter';
import { RUST_FILTER_ABI_VERSION, hasRustFilterApi } from '@/audio-worklets/rustFilter';
import { instantiateCppFilter } from '@/audio-worklets/cppFilter';
import { instantiateDwgsFilter } from '@/audio-worklets/dwgsFilter';

/** One Web Audio render quantum: the k-rate granularity of the filter's AudioParams. */
export const RENDER_QUANTUM = 128;

/** One instance of a filter kernel, behind the four calls every processor makes. */
export interface OfflineFilterKernel {
    /** Frames the kernel's buffer holds. */
    readonly maxFrames: number;
    /** `*_configure(sampleRate, cutoff, resonance, type)`; false when refused. */
    configure(cutoff: number, resonance: number, type: number): boolean;
    /** Filter `frames` samples of `input` from `offset` into `output` (in place is fine). */
    process(input: Float32Array, output: Float32Array, offset: number, frames: number): void;
}

/**
 * Instantiate `module` as `source`'s filter at `sampleRate`, with the checks its
 * processor makes in `attach` (exports, ABI, the rate). Throws with the reason.
 */
export function createFilterKernel(
    source: StagedFilterSource,
    module: WebAssembly.Module,
    sampleRate: number,
): OfflineFilterKernel {
    switch (source) {
        case 'wam': {
            const x = new WebAssembly.Instance(module, {}).exports;
            if (!hasWamFilterApi(x)) throw new Error('wamFilter.wasm is missing its exports');
            const abi = x.abiVersion();
            if (abi !== WAM_FILTER_ABI_VERSION) throw new Error(`wamFilter.wasm ABI ${abi}, expected ${WAM_FILTER_ABI_VERSION}`);
            const maxFrames = x.maxFrames();
            const inBuf = new Float32Array(x.memory.buffer, x.inPtr(), maxFrames);
            const outBuf = new Float32Array(x.memory.buffer, x.outPtr(), maxFrames);
            return {
                maxFrames,
                configure: (c, q, t) => x.configure(sampleRate, c, q, t) === 1,
                process(input, output, offset, frames) {
                    inBuf.set(input.subarray(offset, offset + frames));
                    const done = x.process(frames);
                    output.set(outBuf.subarray(0, done), offset);
                },
            };
        }
        case 'rust': {
            const x = new WebAssembly.Instance(module, {}).exports;
            if (!hasRustFilterApi(x)) throw new Error('rust_osc.wasm is missing rflt_* exports');
            const abi = x.rosc_abi_version();
            if (abi !== RUST_FILTER_ABI_VERSION) throw new Error(`rust_osc.wasm ABI ${abi}, expected ${RUST_FILTER_ABI_VERSION}`);
            if (x.rosc_init(sampleRate) !== 1) throw new Error(`rosc_init(${sampleRate}) refused the rate`);
            const maxFrames = x.rosc_max_frames();
            const buf = new Float32Array(x.memory.buffer, x.rflt_buf_ptr(), maxFrames);
            return {
                maxFrames,
                configure: (c, q, t) => x.rflt_configure(sampleRate, c, q, t) === 1,
                process(input, output, offset, frames) {
                    buf.set(input.subarray(offset, offset + frames));
                    const done = x.rflt_process(frames);
                    output.set(buf.subarray(0, done), offset);
                },
            };
        }
        case 'cpp': {
            const x = instantiateCppFilter(module);
            if (x.cflt_configure(sampleRate, 20000, 0.7071, 0) !== 1) throw new Error(`cflt_configure refused the rate ${sampleRate}`);
            x.cflt_reset();
            const maxFrames = x.cosc_max_frames();
            const buf = new Float32Array(x.memory.buffer, x.cflt_buf_ptr(), maxFrames);
            return {
                maxFrames,
                configure: (c, q, t) => x.cflt_configure(sampleRate, c, q, t) === 1,
                process(input, output, offset, frames) {
                    buf.set(input.subarray(offset, offset + frames));
                    const done = x.cflt_process(frames);
                    output.set(buf.subarray(0, done), offset);
                },
            };
        }
        case 'dwgs': {
            const x = instantiateDwgsFilter(module);
            if (x.dflt_configure(sampleRate, 20000, 0.7071, 0) !== 1) throw new Error(`dflt_configure refused the rate ${sampleRate}`);
            x.dflt_reset();
            const maxFrames = x.dwgs_max_frames();
            const buf = new Float32Array(x.memory.buffer, x.dflt_buf_ptr(), maxFrames);
            return {
                maxFrames,
                configure: (c, q, t) => x.dflt_configure(sampleRate, c, q, t) === 1,
                process(input, output, offset, frames) {
                    buf.set(input.subarray(offset, offset + frames));
                    const done = x.dflt_process(frames);
                    output.set(buf.subarray(0, done), offset);
                },
            };
        }
    }
}

/** A setting of the voice's filter knobs from `time` (seconds from the note start). */
export interface FilterKnobPoint {
    time: number;
    filterCutoff?: number;
    filterResonance?: number;
}

/**
 * The kernel settings in force at each render quantum, as the processor reads
 * its k-rate params: the value at the quantum's start time, i.e. the latest point
 * at or before it. `params` is the note's setting at time 0.
 */
export function kernelSettingsTimeline(
    params: Pick<SynthParams, 'filterCutoff' | 'filterResonance'>,
    type: FilterType,
    sampleRate: number,
    curve: readonly FilterKnobPoint[] = [],
): (quantumStartSeconds: number) => WamFilterSettings {
    const points = curve.filter((p) => p.time > 0).slice().sort((a, b) => a.time - b.time);
    const toKernel = (cutoff: number, knob: number): WamFilterSettings => ({
        cutoff: Math.max(20, Math.min(maxFilterCutoff(sampleRate), cutoff)),
        resonance: kernelResonance(type, knob),
        type: FILTER_TYPE_ID[type],
    });
    return (t) => {
        let cutoff = params.filterCutoff;
        let knob = params.filterResonance;
        for (const p of points) {
            if (p.time > t) break;
            if (p.filterCutoff !== undefined) cutoff = p.filterCutoff;
            if (p.filterResonance !== undefined) knob = p.filterResonance;
        }
        return toKernel(cutoff, knob);
    };
}

/**
 * Run `input` through `kernel` the way its processor does, one render quantum at a
 * time, reading the settings at each quantum's start. Returns a new buffer.
 */
export function runFilterKernel(
    kernel: OfflineFilterKernel,
    input: Float32Array,
    sampleRate: number,
    settingsAt: (quantumStartSeconds: number) => WamFilterSettings,
): Float32Array {
    const output = new Float32Array(input.length);
    let applied: WamFilterSettings | null = null;
    for (let at = 0; at < input.length; at += RENDER_QUANTUM) {
        const n = Math.min(RENDER_QUANTUM, input.length - at);
        const next = settingsAt(at / sampleRate);
        if (filterSettingsChanged(applied, next) && kernel.configure(next.cutoff, next.resonance, next.type)) {
            applied = next;
        }
        if (!applied) continue; // never configured: the processor stays silent rather than pass raw audio
        for (let k = 0; k < n; k += kernel.maxFrames) {
            kernel.process(input, output, at + k, Math.min(kernel.maxFrames, n - k));
        }
    }
    return output;
}

export function isStagedFilterSource(source: unknown): source is StagedFilterSource {
    return (STAGED_FILTER_SOURCES as readonly unknown[]).includes(source);
}

/** Reasons already reported this session, per source: a bounce renders per hit, so say each once. */
const reported = new Set<string>();

function fallback(source: StagedFilterSource, reason: string): null {
    const key = `${source}:${reason}`;
    if (!reported.has(key)) {
        reported.add(key);
        logFilterSourceFallback(
            FILTER_SOURCE_LABELS[source],
            FILTER_SOURCE_LABELS.native,
            `${reason} (offline render)`,
            filterSourceIssueId(source),
        );
    }
    return null;
}

/** Test seam: forget which reasons were already reported. */
export function resetOfflineFilterStageReportsForTests(): void {
    reported.clear();
}

/**
 * A fresh kernel of `source` for one bounced note, or null when it cannot run
 * (reported once; the caller then uses the native biquad, same response).
 */
export async function acquireOfflineFilterKernel(
    source: StagedFilterSource,
    sampleRate: number,
): Promise<OfflineFilterKernel | null> {
    const stage = getFilterStage(source);
    if (!stage) return fallback(source, 'audio engine not initialized');
    let loaded;
    try {
        loaded = await stage.loadOfflineModule();
    } catch (e) {
        return fallback(source, `module load threw: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!loaded.module) return fallback(source, loaded.reason ?? `${stage.spec.moduleName} unavailable`);
    try {
        return createFilterKernel(source, loaded.module, sampleRate);
    } catch (e) {
        return fallback(source, e instanceof Error ? e.message : String(e));
    }
}

/**
 * Filter one bounced note's pre-filter samples through `kernel`, with the part's
 * settings (and the note's filter curve, if it has one), as the live stage would.
 */
export function filterNoteOffline(opts: {
    kernel: OfflineFilterKernel;
    samples: Float32Array;
    sampleRate: number;
    params: Pick<SynthParams, 'filterCutoff' | 'filterResonance'>;
    type: FilterType;
    curve?: readonly FilterKnobPoint[];
}): Float32Array {
    const { kernel, samples, sampleRate, params, type, curve } = opts;
    return runFilterKernel(kernel, samples, sampleRate, kernelSettingsTimeline(params, type, sampleRate, curve));
}
