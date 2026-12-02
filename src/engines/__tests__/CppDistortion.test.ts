// The main-thread bridge of the "C++ distortion" (#1663): it is the shared
// distortion stage machinery on the C++ kernel's module, so what is tested here is
// what differs — the processor it runs, the module it shares with the `cpp-*`
// oscillator and the C++ filter, and that each distortion source is its own slot.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CppDistortion, getCppDistortion, setCppDistortion } from '../CppDistortion';
import { CppFilter, setCppFilter } from '../CppFilter';
import { CPP_OSC_WASM, loadCppOscModule, resetCppOscModuleForTests } from '../CppOscillator';
import { DwgsDistortion, getDwgsDistortion, setDwgsDistortion } from '../DwgsDistortion';
import { resetDwgsOscModuleForTests } from '../DwgsOscillator';
import { RustDistortion, getRustDistortion, setRustDistortion } from '../RustDistortion';
import { resetRustOscModuleForTests } from '../RustOscillator';
import { WamDistortion, getWamDistortion, setWamDistortion } from '../WamDistortion';
import { getDistortionStage } from '../distortionStages';
import { CPP_DISTORTION_PROCESSOR } from '../../audio-worklets/cppDistortion';
import { CPP_FILTER_PARAMS } from '../../audio-worklets/cppFilter';
import { DWGS_DISTORTION_PROCESSOR } from '../../audio-worklets/dwgsDistortion';
import { WAM_DISTORTION_PARAMS, WAM_DISTORTION_PROCESSOR } from '../../audio-worklets/wamDistortion';

/** The smallest valid module: `\0asm` + version 1. Enough for compile. */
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
        [CPP_FILTER_PARAMS.cutoff, param()],
        [CPP_FILTER_PARAMS.resonance, param()],
        [CPP_FILTER_PARAMS.type, param()],
    ]);
    connect = vi.fn();
    disconnect = vi.fn();
    readonly name: string;
    readonly options: { processorOptions: { module: unknown } };
    constructor(_context: unknown, name: string, options: { processorOptions: { module: unknown } }) {
        this.name = name;
        this.options = options;
        created.push(this);
        setTimeout(() => this.port.onmessage?.({ data: { type: 'ready', maxFrames: 1024 } }), 0);
    }
}

function makeContext() {
    const addModule = vi.fn(() => Promise.resolve());
    const ctx = {
        state: 'running',
        currentTime: 0,
        audioWorklet: { addModule },
    } as unknown as AudioContext;
    return Object.assign(ctx, { addModule });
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
    resetCppOscModuleForTests();
    resetRustOscModuleForTests();
    resetDwgsOscModuleForTests();
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    stubFetch(EMPTY_WASM);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setCppDistortion(null);
    setCppFilter(null);
    setRustDistortion(null);
    setDwgsDistortion(null);
    setWamDistortion(null);
    resetCppOscModuleForTests();
    resetRustOscModuleForTests();
    resetDwgsOscModuleForTests();
});

describe('CppDistortion.init', () => {
    it('runs the cpp-distortion processor on the module the cpp-* oscillator uses, and pools the probe node', async () => {
        const ctx = makeContext();
        const distortion = new CppDistortion('cpp-distortion.js');

        const result = await distortion.init(ctx);

        expect(result).toEqual({ ok: true, reason: 'maxFrames=1024' });
        expect(distortion.isReady).toBe(true);
        expect(distortion.spec.source).toBe('cpp');
        expect(vi.mocked(fetch).mock.calls[0][0] as string).toContain(CPP_OSC_WASM.replace('.wasm', ''));
        expect(ctx.addModule).toHaveBeenCalledWith('cpp-distortion.js');
        expect(created).toHaveLength(1);
        expect(created[0].name).toBe(CPP_DISTORTION_PROCESSOR);
        expect(created[0].options.processorOptions.module).toBeInstanceOf(WebAssembly.Module);
        expect(distortion.unavailableReason(ctx)).toBeNull();
    });

    it('compiles the module once for the oscillator, the filter and the distortion together', async () => {
        const osc = await loadCppOscModule();
        const filter = new CppFilter('cpp-filter.js');
        const distortion = new CppDistortion('cpp-distortion.js');
        await filter.init(makeContext());
        await distortion.init(makeContext());
        expect(fetch).toHaveBeenCalledTimes(1);
        const compiled = created.map((n) => n.options.processorOptions.module);
        expect(compiled).toHaveLength(2);
        for (const m of compiled) expect(m).toBe(osc.module);
    });

    it('schedules drive and mix like any distortion stage', async () => {
        const ctx = makeContext();
        const distortion = new CppDistortion('cpp-distortion.js');
        await distortion.init(ctx);
        const node = distortion.acquire(ctx)!;

        node.set(3, { drive: 0.55, mix: 0.3 });

        const p = created[0].parameters;
        expect(p.get('drive')!.setValueAtTime).toHaveBeenCalledWith(0.55, 3);
        expect(p.get('mix')!.setValueAtTime).toHaveBeenCalledWith(0.3, 3);
    });

    it('serves a bounce its own copy of the shared module, without needing a live node', async () => {
        const distortion = new CppDistortion('cpp-distortion.js');
        const loaded = await distortion.loadOfflineModule();
        expect(loaded.module).toBeInstanceOf(WebAssembly.Module);
        expect(created).toHaveLength(0);
    });

    it('names the module in its failure, so a missing cpp_osc.wasm is not mistaken for another kernel', async () => {
        stubFetch(null, 404);
        const distortion = new CppDistortion('cpp-distortion.js');
        const result = await distortion.init(makeContext());
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/cpp_osc(_scalar)?\.wasm fetch HTTP 404/);
        expect(distortion.acquire(makeContext())).toBeNull();
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[CppDistortion] unavailable'));
    });
});

describe('distortion stage slots', () => {
    it('keep one handle per source: setting C++ leaves WASM OSC, Rust and DWGS alone', () => {
        const cpp = new CppDistortion('c.js');
        const rust = new RustDistortion('r.js');
        const dwgs = new DwgsDistortion('d.js');
        const wam = new WamDistortion('w.js', 'f.wasm');
        setCppDistortion(cpp);
        setRustDistortion(rust);
        setDwgsDistortion(dwgs);
        setWamDistortion(wam);
        expect(getCppDistortion()).toBe(cpp);
        expect(getDistortionStage('cpp')).toBe(cpp);
        setCppDistortion(null);
        expect(getCppDistortion()).toBeNull();
        expect(getRustDistortion()).toBe(rust);
        expect(getDwgsDistortion()).toBe(dwgs);
        expect(getWamDistortion()).toBe(wam);
    });

    it('runs its own processor, so a C++ part is never served another kernel', async () => {
        const ctx = makeContext();
        const cpp = new CppDistortion('c.js');
        const wam = new WamDistortion('w.js', 'wamFilter.wasm');
        const dwgs = new DwgsDistortion('d.js');
        await Promise.all([cpp.init(ctx), wam.init(ctx), dwgs.init(ctx)]);
        expect(created.map((n) => n.name).sort())
            .toEqual([CPP_DISTORTION_PROCESSOR, DWGS_DISTORTION_PROCESSOR, WAM_DISTORTION_PROCESSOR].sort());
    });
});
