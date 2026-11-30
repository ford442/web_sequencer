/**
 * The wasm filter stages in a bounce (#1663) on the real binaries: what
 * `renderSynthToBuffer` runs offline is what the live stage's AudioWorklet runs.
 *
 * Integration tier: needs `pnpm run build:wasm:wamfilter`, `build:wasm:rust`,
 * `build:wasm:cpp` and `build:wasm:dwgs` (or `build:native`); requireRepoArtifacts
 * fails each source's suite closed when its binary is missing.
 *
 * For every staged source (WASM OSC, Rust, C++, DWGS) × response (LP / BP / HP):
 *   1. the offline kernel (`createFilterKernel` + `filterNoteOffline`) and the
 *      live processor, fed the same note and the settings `Voice.applyFilter`
 *      schedules, agree BIT FOR BIT — so a bounce sounds like the live note up to
 *      the input it is given (the documented tolerance is zero for the filter);
 *   2. a setting that changes mid-note (a filter curve) lands on the same render
 *      quantum in both, and they still agree bit for bit;
 *   3. it is not a pass-through: the filter changes the signal.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireRepoArtifacts } from '@/test/helpers/requireRepoArtifacts';
import { RENDER_QUANTUM, createFilterKernel, filterNoteOffline } from '../OfflineFilterStage';
import type { StagedFilterSource } from '../../../engines/filterStages';
import { FILTER_TYPE_ID, kernelResonance, maxFilterCutoff } from '../../../engines/backends/filterSource';
import type { FilterType } from '../../../types/synth';
import { WAM_FILTER_PROCESSOR } from '../../../audio-worklets/wamFilter';
import { RUST_FILTER_PROCESSOR } from '../../../audio-worklets/rustFilter';
import { CPP_FILTER_PROCESSOR } from '../../../audio-worklets/cppFilter';
import { DWGS_FILTER_PROCESSOR } from '../../../audio-worklets/dwgsFilter';

const RATE = 48000;
const ROOT = join(__dirname, '../../../..');

const SOURCES: ReadonlyArray<{ source: StagedFilterSource; wasm: string; processor: string; load: () => Promise<unknown> }> = [
    { source: 'wam', wasm: 'src/wasm/wamFilter.wasm', processor: WAM_FILTER_PROCESSOR, load: () => import('../../../audio-worklets/wam-filter-processor') },
    { source: 'rust', wasm: 'public/rust_osc.wasm', processor: RUST_FILTER_PROCESSOR, load: () => import('../../../audio-worklets/rust-filter-processor') },
    { source: 'cpp', wasm: 'public/cpp_osc.wasm', processor: CPP_FILTER_PROCESSOR, load: () => import('../../../audio-worklets/cpp-filter-processor') },
    { source: 'dwgs', wasm: 'public/dwgs_osc.wasm', processor: DWGS_FILTER_PROCESSOR, load: () => import('../../../audio-worklets/dwgs-filter-processor') },
];

/* ---- the processors, driven the way the audio thread drives them ---- */

type Processor = {
    port: { posted: Array<{ type: string }> };
    process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
};
type ProcessorCtor = new (options: { processorOptions: { module: unknown } }) => Processor;
const registered = new Map<string, ProcessorCtor>();
const g = globalThis as unknown as {
    sampleRate?: number;
    AudioWorkletProcessor?: unknown;
    registerProcessor?: (name: string, ctor: ProcessorCtor) => void;
};

beforeAll(() => {
    g.AudioWorkletProcessor = class {
        readonly port = { posted: [] as unknown[], onmessage: null, postMessage(m: unknown) { this.posted.push(m); } };
    };
    g.registerProcessor = (name, ctor) => { registered.set(name, ctor); };
    g.sampleRate = RATE;
});

/** A bright, non-periodic test note: a detuned saw pair plus a little noise (fixed seed). */
function note(frames: number): Float32Array {
    const out = new Float32Array(frames);
    let seed = 12345;
    for (let i = 0; i < frames; i++) {
        seed = (seed * 1103515245 + 12345) >>> 0;
        const t = i / RATE;
        out[i] = 0.4 * (((t * 220) % 1) * 2 - 1) + 0.3 * (((t * 331.7) % 1) * 2 - 1) + 0.1 * (seed / 2 ** 32 - 0.5);
    }
    return out;
}

/** What `Voice.applyFilter` schedules on the stage's k-rate params for these knobs. */
function liveParams(type: FilterType, cutoff: number, knob: number): Record<string, Float32Array> {
    return {
        cutoff: new Float32Array([Math.max(20, Math.min(maxFilterCutoff(RATE), cutoff))]),
        resonance: new Float32Array([kernelResonance(type, knob)]),
        type: new Float32Array([FILTER_TYPE_ID[type]]),
    };
}

/** Stream `input` through a fresh processor; `paramsAt(block)` gives each quantum's params. */
function live(ctor: ProcessorCtor, module: WebAssembly.Module, input: Float32Array, paramsAt: (block: number) => Record<string, Float32Array>): Float32Array {
    const node = new ctor({ processorOptions: { module } });
    expect(node.port.posted[0]?.type).toBe('ready');
    const result = new Float32Array(input.length);
    for (let at = 0, b = 0; at < input.length; at += RENDER_QUANTUM, b++) {
        const out = new Float32Array(RENDER_QUANTUM);
        expect(node.process([[input.subarray(at, at + RENDER_QUANTUM)]], [[out]], paramsAt(b))).toBe(true);
        result.set(out, at);
    }
    return result;
}

const TYPES: readonly FilterType[] = ['lp', 'bp', 'hp'];
const FRAMES = 64 * RENDER_QUANTUM;

describe.each(SOURCES)('the $source filter stage: bounce == live', ({ source, wasm, processor, load }) => {
    let module: WebAssembly.Module;
    let Ctor: ProcessorCtor;

    beforeAll(async () => {
        requireRepoArtifacts([wasm]);
        module = new WebAssembly.Module(new Uint8Array(readFileSync(join(ROOT, wasm))));
        await load();
        Ctor = registered.get(processor)!;
        expect(Ctor, `${processor} registered`).toBeDefined();
    });

    it.each(TYPES)('%s: the offline kernel is the live processor, bit for bit', (type) => {
        const input = note(FRAMES);
        const params = { filterCutoff: 1400, filterResonance: type === 'bp' ? 4 : 9 };
        const offline = filterNoteOffline({ kernel: createFilterKernel(source, module, RATE), samples: input, sampleRate: RATE, params, type });
        const ref = live(Ctor, module, input, () => liveParams(type, params.filterCutoff, params.filterResonance));
        expect(Array.from(offline)).toEqual(Array.from(ref));
        // …and it filtered: not a pass-through, not silence.
        let diff = 0;
        let energy = 0;
        for (let i = 0; i < FRAMES; i++) {
            diff += (offline[i]! - input[i]!) ** 2;
            energy += offline[i]! ** 2;
        }
        expect(diff).toBeGreaterThan(1e-3);
        expect(energy).toBeGreaterThan(1e-3);
    });

    it('a mid-note change (filter curve) lands on the same quantum as live, still bit for bit', () => {
        const input = note(FRAMES);
        const type: FilterType = 'lp';
        const changeBlock = 20;
        // Mid-quantum on purpose: a k-rate param takes it at the next quantum start.
        const changeTime = (changeBlock * RENDER_QUANTUM - 40) / RATE;
        const offline = filterNoteOffline({
            kernel: createFilterKernel(source, module, RATE),
            samples: input,
            sampleRate: RATE,
            params: { filterCutoff: 600, filterResonance: 6 },
            type,
            curve: [{ time: changeTime, filterCutoff: 5000, filterResonance: 2 }],
        });
        const ref = live(Ctor, module, input, (b) => (b < changeBlock ? liveParams(type, 600, 6) : liveParams(type, 5000, 2)));
        expect(Array.from(offline)).toEqual(Array.from(ref));
    });

    it('clamps an out-of-range cutoff exactly as the live stage is scheduled', () => {
        const input = note(16 * RENDER_QUANTUM);
        const offline = filterNoteOffline({
            kernel: createFilterKernel(source, module, RATE),
            samples: input,
            sampleRate: RATE,
            params: { filterCutoff: 96000, filterResonance: 0 },
            type: 'hp',
        });
        const ref = live(Ctor, module, input, () => liveParams('hp', 96000, 0));
        expect(Array.from(offline)).toEqual(Array.from(ref));
    });
});
