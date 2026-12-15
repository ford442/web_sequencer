// The main-thread bridge of the "WASM OSC distortion" (#1663): load, probe, pool, and
// fail loudly with a reason `Voice` can report.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WamDistortion, getWamDistortion, setWamDistortion } from '../WamDistortion';
import { WAM_FILTER_READY_TIMEOUT_MS } from '../WamFilter';
import { WAM_DISTORTION_PARAMS, WAM_DISTORTION_PROCESSOR } from '../../audio-worklets/wamDistortion';

const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const param = () => ({ setValueAtTime: vi.fn(), cancelScheduledValues: vi.fn() });

let created: FakeWorkletNode[] = [];
let reply: 'ready' | 'error' | 'silent' = 'ready';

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
        setTimeout(() => {
            if (reply === 'ready') this.port.onmessage?.({ data: { type: 'ready', maxFrames: 1024 } });
            if (reply === 'error') this.port.onmessage?.({ data: { type: 'error', reason: 'boom in worklet' } });
        }, 0);
    }
}

function makeContext(overrides: Record<string, unknown> = {}) {
    return { state: 'running', currentTime: 0, audioWorklet: { addModule: vi.fn(() => Promise.resolve()) }, ...overrides } as unknown as AudioContext;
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
    reply = 'ready';
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    stubFetch(EMPTY_WASM);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setWamDistortion(null);
});

describe('WamDistortion.init', () => {
    it('compiles the filter\'s module, loads its own worklet, and pools the probe node', async () => {
        const addModule = vi.fn(() => Promise.resolve());
        const ctx = makeContext({ audioWorklet: { addModule } });
        const d = new WamDistortion('dist.js', 'wamFilter.wasm');
        const result = await d.init(ctx);

        expect(result.ok).toBe(true);
        expect(d.isReady).toBe(true);
        expect(fetch).toHaveBeenCalledWith('wamFilter.wasm');
        expect(addModule).toHaveBeenCalledWith('dist.js');
        expect(created).toHaveLength(1);
        expect(created[0].name).toBe(WAM_DISTORTION_PROCESSOR);
        expect(created[0].options.processorOptions.module).toBeInstanceOf(WebAssembly.Module);
        expect(d.unavailableReason(ctx)).toBeNull();
    });

    it('hands out the probe first, then new nodes, and takes released nodes back', async () => {
        const ctx = makeContext();
        const d = new WamDistortion('w.js', 'f.wasm');
        await d.init(ctx);
        const a = d.acquire(ctx)!;
        const b = d.acquire(ctx)!;
        expect(a.node).toBe(created[0]);
        expect(b.node).toBe(created[1]);
        a.release();
        expect(created[0].disconnect).toHaveBeenCalled();
        expect(d.acquire(ctx)).toBe(a);
        expect(d.nodeCount).toBe(2);
    });

    it('schedules drive and mix at the given time, and clears them on release', async () => {
        const ctx = makeContext();
        const d = new WamDistortion('w.js', 'f.wasm');
        await d.init(ctx);
        const node = d.acquire(ctx)!;
        node.set(2.5, { drive: 0.75, mix: 0.4 });
        const p = created[0].parameters;
        expect(p.get('drive')!.setValueAtTime).toHaveBeenCalledWith(0.75, 2.5);
        expect(p.get('mix')!.setValueAtTime).toHaveBeenCalledWith(0.4, 2.5);
        const cancel = p.get('drive')!.cancelScheduledValues;
        node.release();
        expect(cancel).toHaveBeenCalled();
    });

    it('refuses a different context (an offline render) with a reason', async () => {
        const d = new WamDistortion('w.js', 'f.wasm');
        await d.init(makeContext());
        const offline = makeContext();
        expect(d.unavailableReason(offline)).toMatch(/different AudioContext/);
        expect(d.acquire(offline)).toBeNull();
    });

    it('reports an unreachable wasm by URL and status', async () => {
        stubFetch(null, 404);
        const d = new WamDistortion('w.js', 'missing.wasm');
        const result = await d.init(makeContext());
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/HTTP 404 \(missing\.wasm\)/);
        expect(d.unavailableReason(makeContext())).toMatch(/HTTP 404/);
        expect(d.acquire(makeContext())).toBeNull();
    });

    it('names the missing browser feature when the module does not validate', async () => {
        stubFetch(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
        const d = new WamDistortion('w.js', 'f.wasm');
        const result = await d.init(makeContext());
        expect(result.reason).toMatch(/does not validate: engine lacks WASM simd\/bulk-memory/);
        expect(d.isSupported).toBe(false);
    });

    it('is unsupported where AudioWorklet does not exist', async () => {
        const d = new WamDistortion('w.js', 'f.wasm');
        const result = await d.init(makeContext({ audioWorklet: undefined }));
        expect(result).toMatchObject({ ok: false, reason: 'AudioWorklet unavailable' });
        expect(d.isSupported).toBe(false);
    });

    it('fails with the worklet reason when addModule rejects', async () => {
        const ctx = makeContext({ audioWorklet: { addModule: vi.fn(() => Promise.reject(new Error('404 worklet'))) } });
        const result = await new WamDistortion('broken.js', 'f.wasm').init(ctx);
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/AudioWorklet\.addModule failed: 404 worklet/);
    });

    it('fails when the probe node reports an instantiation error in the worklet', async () => {
        reply = 'error';
        const d = new WamDistortion('w.js', 'f.wasm');
        const result = await d.init(makeContext());
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/worklet init error: boom in worklet/);
        expect(d.isReady).toBe(false);
        expect(d.nodeCount).toBe(0);
    });

    it('gives up, with a reason, when the probe never answers', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            reply = 'silent';
            let result: Awaited<ReturnType<WamDistortion['init']>> | null = null;
            void new WamDistortion('w.js', 'f.wasm').init(makeContext()).then((r) => { result = r; });
            // Wait for the outcome rather than counting ticks: compile finishes off-thread, so how many
            // real ticks pass before the ready-timer exists depends on machine load (a count of 100 lost
            // that race). A hang still fails: by the test timeout.
            while (!result) {
                await new Promise((resolve) => setImmediate(resolve));
                await vi.advanceTimersByTimeAsync(WAM_FILTER_READY_TIMEOUT_MS + 10);
            }
            expect((result as unknown as { reason: string }).reason).toMatch(/worklet ready timeout/);
        } finally {
            vi.useRealTimers();
        }
    });

    it('is not ready, and says why, before init has run', () => {
        expect(new WamDistortion('w.js', 'f.wasm').unavailableReason(makeContext())).toBe('not initialized');
    });

    it('loads the module for an offline render even when its worklet never started, and retries a failed load', async () => {
        const d = new WamDistortion('w.js', 'f.wasm');
        stubFetch(null, 500);
        expect((await d.loadOfflineModule()).module).toBeNull();
        stubFetch(EMPTY_WASM);
        const second = await d.loadOfflineModule();
        expect(second.module).toBeInstanceOf(WebAssembly.Module);
        expect(await d.loadOfflineModule()).toBe(second); // cached once it worked
    });
});

describe('process-wide handle', () => {
    it('is set and cleared', () => {
        const d = new WamDistortion('w.js', 'f.wasm');
        setWamDistortion(d);
        expect(getWamDistortion()).toBe(d);
        setWamDistortion(null);
        expect(getWamDistortion()).toBeNull();
    });
});
