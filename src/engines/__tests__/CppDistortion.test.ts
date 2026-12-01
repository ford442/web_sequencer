// The main-thread bridge of the "C++ OSC distortion" (#1663): it is the shared
// distortion stage machinery (`DistortionStage`) on the C++ kernel's module, so what is
// tested here is what differs — the processor it runs, the module it shares with the
// `cpp-*` oscillator and the C++ filter, and that each distortion source is its own slot.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CppDistortion, getCppDistortion, setCppDistortion } from '../CppDistortion';
import { CPP_OSC_WASM, loadCppOscModule, resetCppOscModuleForTests } from '../CppOscillator';
import { WamDistortion, getWamDistortion, setWamDistortion } from '../WamDistortion';
import { getDistortionStage } from '../distortionStages';
import { CPP_DISTORTION_PARAMS, CPP_DISTORTION_PROCESSOR } from '../../audio-worklets/cppDistortion';
import { WAM_DISTORTION_PROCESSOR } from '../../audio-worklets/wamDistortion';

/** The smallest valid module: `\0asm` + version 1. Enough for compile. */
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

const param = () => ({ setValueAtTime: vi.fn(), cancelScheduledValues: vi.fn() });

let created: FakeWorkletNode[] = [];
/** What every fake node's worklet answers once constructed. */
let reply: { type: 'ready'; maxFrames: number } | { type: 'error'; reason: string } = { type: 'ready', maxFrames: 1024 };

class FakeWorkletNode {
    port: { onmessage: ((e: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> } = {
        onmessage: null,
        postMessage: vi.fn(),
    };
    parameters = new Map<string, ReturnType<typeof param>>([
        [CPP_DISTORTION_PARAMS.drive, param()],
        [CPP_DISTORTION_PARAMS.mix, param()],
    ]);
    connect = vi.fn();
    disconnect = vi.fn();
    readonly name: string;
    readonly options: { processorOptions: { module: unknown } };
    constructor(_context: unknown, name: string, options: { processorOptions: { module: unknown } }) {
        this.name = name;
        this.options = options;
        created.push(this);
        const answer = reply;
        setTimeout(() => this.port.onmessage?.({ data: answer }), 0);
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
    reply = { type: 'ready', maxFrames: 1024 };
    resetCppOscModuleForTests();
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    stubFetch(EMPTY_WASM);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setCppDistortion(null);
    setWamDistortion(null);
    resetCppOscModuleForTests();
});

describe('CppDistortion.init', () => {
    it('runs the cpp-distortion processor on the module the cpp-* oscillator uses, and pools the probe node', async () => {
        const ctx = makeContext();
        const stage = new CppDistortion('cpp-distortion.js');

        const result = await stage.init(ctx);

        expect(result.ok).toBe(true);
        expect(stage.isReady).toBe(true);
        expect(stage.spec.source).toBe('cpp');
        expect(vi.mocked(fetch).mock.calls[0][0] as string).toContain(CPP_OSC_WASM);
        expect(ctx.addModule).toHaveBeenCalledWith('cpp-distortion.js');
        expect(created).toHaveLength(1);
        expect(created[0].name).toBe(CPP_DISTORTION_PROCESSOR);
        expect(created[0].options.processorOptions.module).toBeInstanceOf(WebAssembly.Module);
        expect(stage.unavailableReason(ctx)).toBeNull();
    });

    it('compiles the module once for the oscillator and the distortion together', async () => {
        const osc = await loadCppOscModule();
        const stage = new CppDistortion('cpp-distortion.js');
        await stage.init(makeContext());
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(created[0].options.processorOptions.module).toBe(osc.module);
    });

    it('schedules drive and mix at the given time, and clears them on release', async () => {
        const ctx = makeContext();
        const stage = new CppDistortion('cpp-distortion.js');
        await stage.init(ctx);
        const node = stage.acquire(ctx)!;

        node.set(2, { drive: 0.75, mix: 0.4 });

        const p = created[0].parameters;
        expect(p.get('drive')!.setValueAtTime).toHaveBeenCalledWith(0.75, 2);
        expect(p.get('mix')!.setValueAtTime).toHaveBeenCalledWith(0.4, 2);
        node.release();
        expect(p.get('drive')!.cancelScheduledValues).toHaveBeenCalled();
        expect(stage.acquire(ctx)).toBe(node); // back in the pool
    });

    it('names the module in its failure, so a missing cpp_osc.wasm is not mistaken for another stage', async () => {
        stubFetch(null, 404);
        const stage = new CppDistortion('cpp-distortion.js');
        const result = await stage.init(makeContext());
        expect(result.ok).toBe(false);
        expect(result.reason).toContain(`${CPP_OSC_WASM} fetch HTTP 404`);
        expect(stage.unavailableReason(makeContext())).toContain(CPP_OSC_WASM);
        expect(stage.acquire(makeContext())).toBeNull();
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[CppDistortion] unavailable'));
    });

    it('reports a worklet that refuses the module (wrong ABI, missing cdst_*) as its own failure', async () => {
        reply = { type: 'error', reason: 'cpp_osc.wasm is missing cdst_* exports' };
        const stage = new CppDistortion('cpp-distortion.js');
        const result = await stage.init(makeContext());
        expect(result.ok).toBe(false);
        expect(result.reason).toContain('cdst_* exports');
        expect(stage.acquire(makeContext())).toBeNull();
        expect(stage.nodeCount).toBe(0);
    });

    it('refuses a different context (an offline render) with a reason, and is not ready before init', async () => {
        const stage = new CppDistortion('cpp-distortion.js');
        expect(stage.unavailableReason(makeContext())).toBe('not initialized');
        await stage.init(makeContext());
        expect(stage.unavailableReason(makeContext())).toMatch(/different AudioContext/);
    });

    it('serves an offline render the shared compiled module even when its worklet never started', async () => {
        const stage = new CppDistortion('cpp-distortion.js');
        const loaded = await stage.loadOfflineModule();
        expect(loaded.module).toBeInstanceOf(WebAssembly.Module);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect((await loadCppOscModule()).module).toBe(loaded.module); // one compile, shared
    });

    it('does not cache a failed offline load, so a network blip can recover', async () => {
        const stage = new CppDistortion('cpp-distortion.js');
        stubFetch(null, 500);
        expect((await stage.loadOfflineModule()).module).toBeNull();
        stubFetch(EMPTY_WASM);
        expect((await stage.loadOfflineModule()).module).toBeInstanceOf(WebAssembly.Module);
    });
});

describe('distortion stage slots', () => {
    it('keep one handle per source: setting C++ leaves WASM OSC alone', () => {
        const cpp = new CppDistortion('c.js');
        const wam = new WamDistortion('w.js', 'f.wasm');
        setCppDistortion(cpp);
        setWamDistortion(wam);
        expect(getCppDistortion()).toBe(cpp);
        expect(getDistortionStage('cpp')).toBe(cpp);
        expect(getDistortionStage('wam')).toBe(wam);
        expect(getWamDistortion()).toBe(wam);
        setCppDistortion(null);
        expect(getCppDistortion()).toBeNull();
        expect(getWamDistortion()).toBe(wam);
    });

    it('run different processors, so a source is never served another kernel', async () => {
        const ctx = makeContext();
        const cpp = new CppDistortion('c.js');
        const wam = new WamDistortion('w.js', 'wamFilter.wasm');
        await Promise.all([cpp.init(ctx), wam.init(ctx)]);
        expect(created.map((n) => n.name).sort()).toEqual([CPP_DISTORTION_PROCESSOR, WAM_DISTORTION_PROCESSOR].sort());
        expect(cpp.nodeCount).toBe(1);
        expect(wam.nodeCount).toBe(1);
    });
});
