// The main-thread bridge of the "Rust distortion" (#1663): it is the WASM OSC
// distortion's stage machinery on the Rust kernel's module, so what is tested here is
// what differs — the processor it runs, the module it shares with the `rust-*`
// oscillator and the Rust filter, and that each distortion source is its own slot.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RustDistortion, getRustDistortion, setRustDistortion } from '../RustDistortion';
import { RUST_OSC_WASM, loadRustOscModule, resetRustOscModuleForTests } from '../RustOscillator';
import { RustFilter, setRustFilter } from '../RustFilter';
import { WamDistortion, getWamDistortion, setWamDistortion } from '../WamDistortion';
import { getDistortionStage } from '../distortionStages';
import { RUST_DISTORTION_PROCESSOR } from '../../audio-worklets/rustDistortion';
import { WAM_DISTORTION_PARAMS, WAM_DISTORTION_PROCESSOR } from '../../audio-worklets/wamDistortion';

/** The smallest valid module: `\0asm` + version 1. Enough for validate / compile. */
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

const param = () => ({ setValueAtTime: vi.fn(), cancelScheduledValues: vi.fn() });

let created: FakeWorkletNode[] = [];

class FakeWorkletNode {
    port: { onmessage: ((e: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> } = {
        onmessage: null,
        postMessage: vi.fn(),
    };
    parameters = new Map<string, ReturnType<typeof param>>([
        [WAM_DISTORTION_PARAMS.drive, param()],
        [WAM_DISTORTION_PARAMS.mix, param()],
    ]);
    connect = vi.fn();
    disconnect = vi.fn();
    readonly name: string;
    readonly options: { processorOptions: { module: unknown } };
    constructor(_context: unknown, name: string, options: { processorOptions: { module: unknown } }) {
        this.name = name;
        this.options = options;
        created.push(this);
        // The Rust processor says which path its kernel runs; the WASM OSC one does not.
        const ready = name === RUST_DISTORTION_PROCESSOR
            ? { type: 'ready', simd: true, maxFrames: 1024 }
            : { type: 'ready', maxFrames: 1024 };
        setTimeout(() => this.port.onmessage?.({ data: ready }), 0);
    }
}

function makeContext() {
    return {
        state: 'running',
        currentTime: 0,
        audioWorklet: { addModule: vi.fn(async () => {}) },
    } as unknown as AudioContext;
}

function stubFetch(body: Uint8Array | null, status = 200) {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
        ok: status === 200 && body !== null,
        status,
        arrayBuffer: () => Promise.resolve((body ?? new Uint8Array()).buffer.slice(0)),
    })));
}

beforeEach(() => {
    created = [];
    resetRustOscModuleForTests();
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    stubFetch(EMPTY_WASM);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setRustDistortion(null);
    setWamDistortion(null);
    setRustFilter(null);
    resetRustOscModuleForTests();
});

describe('RustDistortion.init', () => {
    it('runs the rust-distortion processor on the module the rust-* oscillator uses, and pools the probe node', async () => {
        const ctx = makeContext();
        const distortion = new RustDistortion('rust-distortion.js');

        const result = await distortion.init(ctx);

        expect(result.ok).toBe(true);
        expect(distortion.isReady).toBe(true);
        expect(distortion.spec.source).toBe('rust');
        expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain(RUST_OSC_WASM);
        expect(ctx.audioWorklet.addModule).toHaveBeenCalledWith('rust-distortion.js');
        expect(created).toHaveLength(1);
        expect(created[0].name).toBe(RUST_DISTORTION_PROCESSOR);
        expect(created[0].options.processorOptions.module).toBeInstanceOf(WebAssembly.Module);
        expect(distortion.unavailableReason(ctx)).toBeNull();
    });

    it('reports the SIMD path the worklet says its kernel runs; the WASM OSC one keeps its wording', async () => {
        const ctx = makeContext();
        const rust = new RustDistortion('rust-distortion.js');
        const wam = new WamDistortion('w.js', 'wamFilter.wasm');
        const [r, w] = await Promise.all([rust.init(ctx), wam.init(ctx)]);
        expect(r).toEqual({ ok: true, reason: 'maxFrames=1024 simd=true' });
        expect(w).toEqual({ ok: true, reason: 'maxFrames=1024' });
    });

    it('compiles the module once for the oscillator, the filter and the distortion together', async () => {
        const osc = await loadRustOscModule();
        const filter = new RustFilter('rust-filter.js');
        const distortion = new RustDistortion('rust-distortion.js');
        await filter.init(makeContext());
        await distortion.init(makeContext());
        expect(fetch).toHaveBeenCalledTimes(1);
        const compiled = created.map((n) => n.options.processorOptions.module);
        expect(compiled).toHaveLength(2);
        for (const m of compiled) expect(m).toBe(osc.module);
    });

    it('schedules drive and mix like any distortion stage', async () => {
        const ctx = makeContext();
        const distortion = new RustDistortion('rust-distortion.js');
        await distortion.init(ctx);
        const node = distortion.acquire(ctx)!;

        node.set(2, { drive: 0.75, mix: 0.4 });

        const p = created[0].parameters;
        expect(p.get('drive')!.setValueAtTime).toHaveBeenCalledWith(0.75, 2);
        expect(p.get('mix')!.setValueAtTime).toHaveBeenCalledWith(0.4, 2);
    });

    it('pools a released node and hands it out again, to the same stage only', async () => {
        const ctx = makeContext();
        const distortion = new RustDistortion('rust-distortion.js');
        await distortion.init(ctx);
        const a = distortion.acquire(ctx)!;
        a.release();
        expect(distortion.acquire(ctx)).toBe(a);
        expect(distortion.nodeCount).toBe(1);
    });

    it('serves a bounce its own copy of the shared module, without needing a live node', async () => {
        const distortion = new RustDistortion('rust-distortion.js');
        const loaded = await distortion.loadOfflineModule();
        expect(loaded.module).toBeInstanceOf(WebAssembly.Module);
        expect(created).toHaveLength(0);
    });

    it('names the module in its failure, so a missing rust_osc.wasm is not mistaken for the WASM OSC kernel', async () => {
        stubFetch(null, 404);
        const distortion = new RustDistortion('rust-distortion.js');
        const result = await distortion.init(makeContext());
        expect(result.ok).toBe(false);
        expect(result.reason).toContain(`${RUST_OSC_WASM} fetch HTTP 404`);
        expect(distortion.unavailableReason(makeContext())).toContain(RUST_OSC_WASM);
        expect(distortion.acquire(makeContext())).toBeNull();
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[RustDistortion] unavailable'));
    });

    it('names the missing browser feature when the module does not validate (no WASM SIMD)', async () => {
        stubFetch(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
        const distortion = new RustDistortion('rust-distortion.js');
        const result = await distortion.init(makeContext());
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/does not validate: this engine lacks WASM SIMD/);
        expect(distortion.isSupported).toBe(false);
    });

    it('is not ready, and says why, before init has run', () => {
        expect(new RustDistortion('rust-distortion.js').unavailableReason(makeContext())).toBe('not initialized');
    });

    it('is refused for a different context (an offline render), with the reason', async () => {
        const distortion = new RustDistortion('rust-distortion.js');
        await distortion.init(makeContext());
        expect(distortion.unavailableReason(makeContext())).toBe('different AudioContext (offline render)');
    });
});

describe('distortion stage slots', () => {
    it('keep one handle per source: setting Rust leaves WASM OSC alone', () => {
        const rust = new RustDistortion('r.js');
        const wam = new WamDistortion('w.js', 'f.wasm');
        setRustDistortion(rust);
        setWamDistortion(wam);
        expect(getRustDistortion()).toBe(rust);
        expect(getWamDistortion()).toBe(wam);
        expect(getDistortionStage('rust')).toBe(rust);
        expect(getDistortionStage('wam')).toBe(wam);
        setRustDistortion(null);
        expect(getRustDistortion()).toBeNull();
        expect(getWamDistortion()).toBe(wam);
    });

    it('run different processors, so a source is never served the other kernel', async () => {
        const ctx = makeContext();
        const rust = new RustDistortion('r.js');
        const wam = new WamDistortion('w.js', 'wamFilter.wasm');
        await Promise.all([rust.init(ctx), wam.init(ctx)]);
        expect(created.map((n) => n.name).sort()).toEqual([RUST_DISTORTION_PROCESSOR, WAM_DISTORTION_PROCESSOR].sort());
        expect(rust.nodeCount).toBe(1);
        expect(wam.nodeCount).toBe(1);
    });
});
