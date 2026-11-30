// The wasm filter stages in a bounce (#1663): the same kernel the live stage runs,
// driven the way its processor drives it, with the native biquad as the reported
// fallback. The kernels themselves are checked against the processors on the real
// binaries in offlineFilterStage.realWasm.test.ts; here they are fakes.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    RENDER_QUANTUM,
    acquireOfflineFilterKernel,
    createFilterKernel,
    kernelSettingsTimeline,
    resetOfflineFilterStageReportsForTests,
    runFilterKernel,
    type OfflineFilterKernel,
} from '../OfflineFilterStage';
import { setFilterStage, type StagedFilterSource } from '../../../engines/filterStages';
import type { WasmFilterStage } from '../../../engines/WamFilter';
import {
    FILTER_TYPE_ID,
    STAGED_FILTER_SOURCES,
    filterSourceIssueId,
    hostFilterRequest,
    kernelResonance,
    maxFilterCutoff,
} from '../../../engines/backends/filterSource';
import { engineDegradationStore } from '../../../stores/engineDegradationStore';
import { renderSynthToBuffer } from '../../../utils/renderAudio';
import type { SynthParams } from '../../../types';

vi.mock('../OfflineFilterStage', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../OfflineFilterStage')>();
    return { ...actual, acquireOfflineFilterKernel: vi.fn(actual.acquireOfflineFilterKernel) };
});

vi.mock('@/audio/offline/createOfflineContext', () => ({
    createOfflineContext: vi.fn(),
    createOfflineBuffer: vi.fn(),
}));

const SR = 48000;

/** A kernel that records its configure calls and scales by the configured type id + 1. */
function fakeKernel(opts: { maxFrames?: number; refuse?: (cutoff: number) => boolean } = {}) {
    const configures: Array<[number, number, number]> = [];
    const blocks: Array<[number, number]> = [];
    let gain = 0;
    const kernel: OfflineFilterKernel = {
        maxFrames: opts.maxFrames ?? 1024,
        configure(c, q, t) {
            if (opts.refuse?.(c)) return false;
            configures.push([c, q, t]);
            gain = t + 1;
            return true;
        },
        process(input, output, offset, frames) {
            blocks.push([offset, frames]);
            for (let k = 0; k < frames; k++) output[offset + k] = input[offset + k] * gain;
        },
    };
    return { kernel, configures, blocks };
}

const ones = (n: number) => new Float32Array(n).fill(1);

beforeEach(() => {
    resetOfflineFilterStageReportsForTests();
    for (const s of STAGED_FILTER_SOURCES) engineDegradationStore.clear(filterSourceIssueId(s));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    for (const s of STAGED_FILTER_SOURCES) setFilterStage(s, null);
    vi.restoreAllMocks();
});

describe('kernelSettingsTimeline', () => {
    it('schedules what Voice.applyFilter schedules: clamped cutoff, kernel resonance, type id', () => {
        const at = kernelSettingsTimeline({ filterCutoff: 99999, filterResonance: 6 }, 'hp', SR);
        expect(at(0)).toEqual({ cutoff: maxFilterCutoff(SR), resonance: kernelResonance('hp', 6), type: FILTER_TYPE_ID.hp });
        expect(kernelSettingsTimeline({ filterCutoff: 1, filterResonance: 3 }, 'bp', SR)(0))
            .toEqual({ cutoff: 20, resonance: kernelResonance('bp', 3), type: FILTER_TYPE_ID.bp });
    });

    it('follows a filter curve: the latest point at or before the time, each knob on its own', () => {
        const at = kernelSettingsTimeline({ filterCutoff: 500, filterResonance: 2 }, 'lp', SR, [
            { time: 0.2, filterResonance: 8 },
            { time: 0.1, filterCutoff: 1000 },
        ]);
        expect(at(0.05).cutoff).toBe(500);
        expect(at(0.1).cutoff).toBe(1000);
        expect(at(0.15).resonance).toBe(kernelResonance('lp', 2));
        expect(at(0.25)).toMatchObject({ cutoff: 1000, resonance: kernelResonance('lp', 8) });
    });
});

describe('runFilterKernel (the processor loop, offline)', () => {
    it('runs one render quantum at a time and configures once for steady settings', () => {
        const { kernel, configures, blocks } = fakeKernel();
        const out = runFilterKernel(kernel, ones(300), SR, () => ({ cutoff: 1000, resonance: 1, type: 2 }));
        expect(blocks).toEqual([[0, 128], [128, 128], [256, 44]]);
        expect(configures).toEqual([[1000, 1, 2]]);
        expect(Array.from(out).every((v) => v === 3)).toBe(true);
    });

    it('reads the settings at each quantum start (k-rate) and reconfigures only on a change', () => {
        const { kernel, configures } = fakeKernel();
        const change = (RENDER_QUANTUM + 10) / SR; // mid-quantum 1: lands at quantum 2, as a k-rate param does
        const out = runFilterKernel(kernel, ones(4 * RENDER_QUANTUM), SR, (t) =>
            ({ cutoff: 1000, resonance: 1, type: t >= change ? 1 : 0 }));
        expect(configures).toEqual([[1000, 1, 0], [1000, 1, 1]]);
        expect(out[2 * RENDER_QUANTUM - 1]).toBe(1);
        expect(out[2 * RENDER_QUANTUM]).toBe(2);
    });

    it('keeps the last response when a configure is refused, and is silent before the first', () => {
        const { kernel } = fakeKernel({ refuse: (c) => c < 0 });
        const silent = runFilterKernel(kernel, ones(256), SR, () => ({ cutoff: -1, resonance: 1, type: 0 }));
        expect(Array.from(silent).every((v) => v === 0)).toBe(true);

        const { kernel: k2, configures } = fakeKernel({ refuse: (c) => c < 0 });
        const out = runFilterKernel(k2, ones(256), SR, (t) => ({ cutoff: t > 0 ? -1 : 500, resonance: 1, type: 1 }));
        expect(configures).toEqual([[500, 1, 1]]);
        expect(Array.from(out).every((v) => v === 2)).toBe(true);
    });

    it('splits a quantum when the kernel buffer is smaller', () => {
        const { kernel, blocks } = fakeKernel({ maxFrames: 100 });
        runFilterKernel(kernel, ones(128), SR, () => ({ cutoff: 1000, resonance: 1, type: 0 }));
        expect(blocks).toEqual([[0, 100], [100, 28]]);
    });
});

describe('createFilterKernel', () => {
    const empty = () => new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    it.each(STAGED_FILTER_SOURCES)('%s refuses a module without its filter exports, by name', (source) => {
        expect(() => createFilterKernel(source, empty(), SR)).toThrow(/missing/);
    });
});

describe('acquireOfflineFilterKernel', () => {
    const stage = (load: () => Promise<unknown>) => ({
        spec: { moduleName: 'x.wasm' },
        loadOfflineModule: vi.fn(load),
    }) as unknown as WasmFilterStage;

    it.each(STAGED_FILTER_SOURCES)('%s: no stage (engine not started) → null, reported once as an offline fallback', async (source) => {
        expect(await acquireOfflineFilterKernel(source, SR)).toBeNull();
        expect(await acquireOfflineFilterKernel(source, SR)).toBeNull();
        const issue = engineDegradationStore.getIssue(filterSourceIssueId(source));
        expect(issue?.status).toBe('active');
        expect(JSON.stringify(issue)).toMatch(/offline render/);
    });

    it('a stage whose module cannot load → null with its reason', async () => {
        setFilterStage('rust', stage(() => Promise.resolve({ module: null, bytes: 0, reason: 'rust_osc.wasm fetch HTTP 404', unsupported: false })));
        expect(await acquireOfflineFilterKernel('rust', SR)).toBeNull();
        expect(JSON.stringify(engineDegradationStore.getIssue(filterSourceIssueId('rust')))).toMatch(/HTTP 404/);
    });

    it('a module that is not the kernel → null, said', async () => {
        const wrong = new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
        setFilterStage('cpp', stage(() => Promise.resolve({ module: wrong, bytes: 8, reason: null, unsupported: false })));
        expect(await acquireOfflineFilterKernel('cpp', SR)).toBeNull();
        expect(JSON.stringify(engineDegradationStore.getIssue(filterSourceIssueId('cpp')))).toMatch(/cflt_/);
    });
});

// ── through renderSynthToBuffer ──────────────────────────────────────────────

/** A recording offline context; `startRendering` yields `rendered` (the pre-filter note). */
function stubOfflineContext(rendered: Float32Array) {
    const made = {
        biquads: [] as Array<{ type: string }>,
        sources: [] as Array<{ buffer: { getChannelData: () => Float32Array } | null }>,
        oscillators: 0,
        gains: 0,
        toDestination: [] as unknown[],
    };
    const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() });
    const param = () => ({ value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
    const destination = node();
    const ctx = {
        destination,
        createBuffer: (_c: number, length: number) => {
            const data = new Float32Array(length);
            return { length, getChannelData: () => data };
        },
        createBufferSource: () => {
            const s = { ...node(), buffer: null, loop: false, playbackRate: param() };
            made.sources.push(s);
            return s;
        },
        createBiquadFilter: () => {
            const b = { ...node(), type: 'lowpass', frequency: param(), Q: param() };
            made.biquads.push(b);
            return b;
        },
        createGain: () => { made.gains++; return { ...node(), gain: param() }; },
        createOscillator: () => { made.oscillators++; return { ...node(), __osc: true, type: 'sine', frequency: param() }; },
        startRendering: () => Promise.resolve({ length: rendered.length, getChannelData: () => rendered }),
    };
    return { ctx, made };
}

describe('renderSynthToBuffer with a wasm filter stage', () => {
    beforeEach(() => {
        vi.stubGlobal('OscillatorNode', class { static [Symbol.hasInstance](o: { __osc?: boolean }) { return o?.__osc === true; } });
    });
    afterEach(() => vi.unstubAllGlobals());

    const synth = (over: Partial<SynthParams> = {}): SynthParams => ({
        waveform: 'sawtooth', pitch: 0, filterCutoff: 1800, filterResonance: 5,
        attack: 0.01, decay: 0.1, sustain: 0.7, release: 0.2, volume: 0.8, length: 1,
        delayTime: 0, delayFeedback: 0, delayMix: 0, ...over,
    } as SynthParams);

    async function bounce(
        params: SynthParams,
        kernel: OfflineFilterKernel | null,
        engines?: Parameters<typeof renderSynthToBuffer>[3],
        curve?: Parameters<typeof renderSynthToBuffer>[5],
    ) {
        const { createOfflineContext } = await import('@/audio/offline/createOfflineContext');
        const stages = await import('../OfflineFilterStage');
        vi.mocked(stages.acquireOfflineFilterKernel).mockResolvedValue(kernel);
        const raw = new Float32Array(Math.ceil(0.25 * SR)).fill(0.5);
        const first = stubOfflineContext(raw);
        const second = stubOfflineContext(new Float32Array(0));
        vi.mocked(createOfflineContext).mockReset();
        vi.mocked(createOfflineContext).mockReturnValueOnce(first.ctx as never).mockReturnValueOnce(second.ctx as never);
        await renderSynthToBuffer(params, 'A3', 0.25, engines, SR, curve);
        return { first: first.made, second: second.made, firstCtx: first.ctx, acquire: vi.mocked(stages.acquireOfflineFilterKernel) };
    }

    it.each(STAGED_FILTER_SOURCES)(
        '%s: the source is rendered alone, filtered by the kernel, then enveloped — no biquad',
        async (source) => {
            const { kernel, configures } = fakeKernel();
            const { first, second, firstCtx, acquire } = await bounce(synth({ filterSource: source, filterType: 'bp' }), kernel);
            expect(acquire).toHaveBeenCalledWith(source as StagedFilterSource, SR);
            expect(first.biquads).toHaveLength(0);
            expect(first.gains).toBe(0); // the envelope is applied after the filter
            expect(configures[0]).toEqual([1800, kernelResonance('bp', 5), FILTER_TYPE_ID.bp]);
            expect(second.gains).toBe(1);
            expect(second.sources).toHaveLength(1);
            const filtered = second.sources[0].buffer!.getChannelData();
            expect(filtered).toHaveLength(Math.ceil(0.25 * SR));
            expect(filtered[0]).toBe(0.5 * (FILTER_TYPE_ID.bp + 1));
            expect(firstCtx.destination).toBeDefined();
        },
    );

    it('passes the note\'s filter curve to the kernel, block-aligned', async () => {
        const { kernel, configures } = fakeKernel();
        await bounce(synth({ filterSource: 'rust' }), kernel, undefined, [{ time: 0.1, filterCutoff: 4000 }]);
        expect(configures.map((c) => c[0])).toEqual([1800, 4000]);
    });

    it('falls back to the native biquad, with the part\'s response, when the kernel is unavailable', async () => {
        const { first } = await bounce(synth({ filterSource: 'dwgs', filterType: 'hp' }), null);
        expect(first.biquads.map((b) => b.type)).toEqual(['highpass']);
        expect(first.gains).toBe(1);
    });

    it.each([['lp', 'lowpass'], ['bp', 'bandpass'], ['hp', 'highpass']] as const)(
        'the native filter bounces with the part\'s response (%s)',
        async (filterType, biquadType) => {
            const { first, acquire } = await bounce(synth({ filterSource: 'native', filterType }), null);
            expect(acquire).not.toHaveBeenCalled();
            expect(first.biquads.map((b) => b.type)).toEqual([biquadType]);
        },
    );

    it('a wam-* host under a wasm stage is rendered open, as live (not filtered twice)', async () => {
        const wasmEngine = { isReady: true, generate: vi.fn<(...args: unknown[]) => Float32Array>(() => new Float32Array(10)) };
        const { kernel, configures } = fakeKernel();
        await bounce(synth({ waveform: 'wam-saw', filterSource: 'cpp' }), kernel, { wasmEngine });
        const open = hostFilterRequest({ filterCutoff: 1800, filterResonance: 5 }, { source: 'cpp', type: 'lp' }, SR);
        expect(wasmEngine.generate).toHaveBeenCalledWith(220, 0.25, SR, 'saw', open.cutoff, open.resonance);
        expect(configures).toHaveLength(1);
    });

    it('a wam-* host with the legacy native lowpass bounces as it always did (its table is the filter)', async () => {
        const wasmEngine = { isReady: true, generate: vi.fn<(...args: unknown[]) => Float32Array>(() => new Float32Array(10)) };
        const { first } = await bounce(synth({ waveform: 'wam-saw' }), null, { wasmEngine });
        expect(wasmEngine.generate).toHaveBeenCalledWith(220, 0.25, SR, 'saw', 1800, 5);
        expect(first.biquads).toHaveLength(0);
    });

    it('a wam-* host with a native band pass is opened and band-passed by the biquad, as live', async () => {
        const wasmEngine = { isReady: true, generate: vi.fn<(...args: unknown[]) => Float32Array>(() => new Float32Array(10)) };
        const { first } = await bounce(synth({ waveform: 'wam-saw', filterType: 'bp' }), null, { wasmEngine });
        expect(wasmEngine.generate.mock.calls[0][4]).toBe(maxFilterCutoff(SR));
        expect(first.biquads.map((b) => b.type)).toEqual(['bandpass']);
    });
});
