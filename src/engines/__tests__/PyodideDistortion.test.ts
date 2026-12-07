// The Pyodide distortion's bridge (#1663): when the bank is baked, what it refuses to
// play, how the runtime's loading / failure maps to "unavailable", how a voice's node
// is wired and set, and what a bounce waits for. The curve itself — the Python against
// SciPy and its f64 mirror — is `src/pyodide/__tests__/distortionEngine.test.ts`'s; here
// a fake runtime returns what the mirror says.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PyodideDistortion } from '../PyodideDistortion';
import {
    GPU_DISTORTION_CURVE_COUNT,
    GPU_DISTORTION_DRIVE_STEPS,
    GPU_DISTORTION_TABLE_SIZE,
} from '../backends/gpuDistortion';
import { PYODIDE_DISTORTION_MAX_GAIN, pyodideDistortionCurve } from '../backends/pyodideDistortion';
import { makeFakeAudioContext } from '../../test/helpers/gpuDistortionFixture';
import { makeFakePyodide, makeFakeRuntime, type FakePyodideOptions } from '../../test/helpers/pyodideDistortionFixture';

const N = GPU_DISTORTION_TABLE_SIZE;

function setup(py: FakePyodideOptions = {}, runtime: Parameters<typeof makeFakeRuntime>[0] = {}) {
    const fakePy = makeFakePyodide(py);
    const rt = makeFakeRuntime({ status: 'ready', pyodide: fakePy.pyodide, ...runtime });
    const clock = { t: 1000 };
    const stage = new PyodideDistortion(rt.runtime, rt.load, () => clock.t);
    const { ctx, raw, nodes } = makeFakeAudioContext();
    return { ...fakePy, ...rt, stage, clock, ctx, rawCtx: raw, nodes };
}

beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('the bake', () => {
    it('is one Python call for the whole bank, made when the first voice finds the runtime ready', () => {
        const { stage, ctx, generate, calls, proxies } = setup();
        expect(stage.isReady).toBe(false);
        expect(generate).not.toHaveBeenCalled(); // nothing bakes at boot
        expect(stage.unavailableReason(ctx)).toBeNull();
        expect(stage.isReady).toBe(true);
        expect(calls).toEqual([[GPU_DISTORTION_DRIVE_STEPS, N, PYODIDE_DISTORTION_MAX_GAIN]]);
        expect(proxies[0].destroy).toHaveBeenCalledTimes(1); // the Python proxy is given back
        expect(stage.unavailableReason(ctx)).toBeNull();
        expect(generate).toHaveBeenCalledTimes(1); // and baked once
    });

    it('serves the baked curves: the table for a drive is that drive\'s curve', () => {
        const { stage, ctx } = setup();
        stage.unavailableReason(ctx);
        for (const drive of [0, 0.4, 0.73, 1]) {
            const table = stage.tableForDrive(drive)!;
            expect(table).toHaveLength(N);
            expect(Array.from(table)).toEqual(Array.from(pyodideDistortionCurve(Math.round(drive * 100) / 100)));
        }
        // A view into the one bank: nothing is copied per note.
        expect(stage.curveAt(10)!.buffer).toBe(stage.curveAt(90)!.buffer);
        expect(stage.curveAt(-5)).toEqual(stage.curveAt(0));
        expect(stage.curveAt(500)).toEqual(stage.curveAt(100));
    });

    it('keeps its own copy: the bank does not alias what Python handed over', () => {
        const { stage, ctx, proxies } = setup();
        stage.unavailableReason(ctx);
        const handed = proxies[0].toJs.mock.results[0].value as Float32Array;
        const before = stage.curveAt(50)![1000];
        handed.fill(7);
        expect(stage.curveAt(50)![1000]).toBe(before);
    });

    it('refuses a bank that would loop silence, NaN, an overload or a wrong size into the speakers', () => {
        const silent = setup({ corrupt: (bank) => bank.fill(0) });
        expect(silent.stage.unavailableReason(silent.ctx)).toContain('does not reach full scale');
        const nan = setup({ corrupt: (bank) => { bank[5000] = NaN; } });
        expect(nan.stage.unavailableReason(nan.ctx)).toContain('non-finite');
        const loud = setup({ corrupt: (bank) => { bank[5000] = 4; } });
        expect(loud.stage.unavailableReason(loud.ctx)).toContain('outside ±1');
        for (const s of [silent, nan, loud]) {
            expect(s.stage.isReady).toBe(false);
            expect(s.stage.tableForDrive(0.4)).toBeNull();
            expect(s.stage.failure).toContain('the Python bank');
        }
    });

    it('turns a Python error into the reason on its last line, not a crash', () => {
        const err = new Error('Traceback (most recent call last):\n  File "<exec>", line 5\nValueError: a curve needs an odd length');
        const { stage, ctx } = setup({ throws: err });
        expect(stage.unavailableReason(ctx)).toBe('the Python bake threw: ValueError: a curve needs an odd length');
        expect(stage.failure).toContain('odd length');
        expect(stage.isReady).toBe(false);
    });

    it('turns an empty result into a reason', () => {
        const { stage, ctx } = setup({ empty: true });
        expect(stage.unavailableReason(ctx)).toBe('the Python bake returned no samples');
    });

    it('retries a failed bake at most once per window, and recovers when the Python works again', () => {
        const { stage, ctx, generate, clock } = setup({ throws: new Error('boom') });
        expect(stage.unavailableReason(ctx)).toContain('boom');
        expect(stage.unavailableReason(ctx)).toContain('boom');
        expect(generate).toHaveBeenCalledTimes(1); // inside the window: not re-run per note
        clock.t += PyodideDistortion.RETRY_AFTER_MS + 1;
        generate.mockImplementationOnce(() => { throw new Error('boom again'); });
        expect(stage.unavailableReason(ctx)).toContain('boom again');
        expect(generate).toHaveBeenCalledTimes(2);
        clock.t += PyodideDistortion.RETRY_AFTER_MS + 1;
        generate.mockRestore();
        // (a real runtime that now works)
        const ok = makeFakePyodide();
        const rt = makeFakeRuntime({ status: 'ready', pyodide: ok.pyodide });
        const healed = new PyodideDistortion(rt.runtime, rt.load, () => clock.t);
        expect(healed.unavailableReason(ctx)).toBeNull();
        expect(healed.failure).toBeNull();
    });

    it('says so once on the console per distinct reason, not once per note', () => {
        const { stage, ctx, clock } = setup({ throws: new Error('boom') });
        stage.unavailableReason(ctx);
        clock.t += PyodideDistortion.RETRY_AFTER_MS + 1;
        stage.unavailableReason(ctx);
        expect(console.warn).toHaveBeenCalledTimes(1);
    });
});

describe('the Python runtime', () => {
    it('is unavailable while it loads, without baking, and does not ask again', () => {
        const { stage, ctx, load, generate } = setup({}, { status: 'loading', pyodide: null });
        expect(stage.unavailableReason(ctx)).toBe('the Python runtime is still loading');
        expect(generate).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
    });

    it('is asked to load by the first note that selects the source, when nothing else did', () => {
        const { stage, ctx, load, generate } = setup({}, { status: 'not-requested', pyodide: null });
        expect(stage.unavailableReason(ctx)).toBe('the Python runtime is still loading');
        expect(load).toHaveBeenCalledWith('pyodide-distortion');
        expect(generate).not.toHaveBeenCalled();
    });

    it('survives a load request that rejects (the engine reports its own failure)', async () => {
        const { stage, ctx, load } = setup({}, { status: 'not-requested', pyodide: null });
        load.mockRejectedValueOnce(new Error('bootstrap exploded'));
        expect(stage.unavailableReason(ctx)).toBe('the Python runtime is still loading');
        await Promise.resolve();
        await Promise.resolve();
    });

    it('is unavailable, with the load\'s own reason, when it failed — and does not ask again', () => {
        const { stage, ctx, load } = setup({}, { status: 'failed', pyodide: null, reason: 'timed out — is public/pyodide/ vendored?' });
        expect(stage.unavailableReason(ctx)).toBe('the Python runtime failed to load (timed out — is public/pyodide/ vendored?)');
        expect(load).not.toHaveBeenCalled();
    });

    it('plays as soon as the runtime turns ready: the same stage, the next note', () => {
        const { stage, ctx, view, pyodide } = setup({}, { status: 'loading', pyodide: null });
        expect(stage.unavailableReason(ctx)).not.toBeNull();
        view.status = 'ready';
        view.pyodide = pyodide;
        expect(stage.unavailableReason(ctx)).toBeNull();
    });

    it('needs a context that can make a WaveShaperNode', () => {
        const { stage } = setup();
        expect(stage.unavailableReason({} as BaseAudioContext)).toBe('WaveShaperNode is unavailable on this context');
    });
});

describe('whenReady (a bounce can wait for the runtime; a note cannot)', () => {
    it('bakes at once when the runtime is ready', async () => {
        const { stage, load } = setup();
        expect(await stage.whenReady()).toBeNull();
        expect(stage.isReady).toBe(true);
        expect(load).not.toHaveBeenCalled();
    });

    it('asks for the runtime, waits for it, then bakes', async () => {
        const fake = makeFakePyodide();
        const rt = makeFakeRuntime({ status: 'not-requested', pyodide: null });
        rt.load.mockImplementation(() => {
            rt.view.status = 'ready';
            rt.view.pyodide = fake.pyodide;
            return Promise.resolve(fake.pyodide);
        });
        const stage = new PyodideDistortion(rt.runtime, rt.load);
        expect(await stage.whenReady()).toBeNull();
        expect(rt.load).toHaveBeenCalledWith('pyodide-distortion-bounce');
        expect(stage.isReady).toBe(true);
    });

    it('is the load\'s failure when the runtime never comes', async () => {
        const rt = makeFakeRuntime({ status: 'not-requested', pyodide: null });
        const stage = new PyodideDistortion(rt.runtime, rt.load);
        expect(await stage.whenReady()).toBe('the Python runtime is unavailable');
        const failed = makeFakeRuntime({ status: 'failed', pyodide: null, reason: 'no wasm' });
        expect(await new PyodideDistortion(failed.runtime, failed.load).whenReady()).toBe('the Python runtime failed to load (no wasm)');
    });

    it('is the bake\'s failure when Python cannot render the bank', async () => {
        const { stage } = setup({ throws: new Error('ValueError: nope') });
        expect(await stage.whenReady()).toBe('the Python bake threw: ValueError: nope');
    });
});

describe('a voice\'s node', () => {
    it('is a shaper on the baked curve in parallel with a dry gain, and not made while unavailable', () => {
        const down = setup({}, { status: 'loading', pyodide: null });
        expect(down.stage.acquire(down.ctx)).toBeNull();
        expect(down.nodes).toHaveLength(0);

        const { stage, ctx, nodes } = setup();
        const node = stage.acquire(ctx)!;
        expect(node).not.toBeNull();
        const [input, output, shaper, dry, wet] = nodes;
        expect(shaper.oversample).toBe('none');
        expect(input.connect).toHaveBeenCalledWith(shaper);
        expect(input.connect).toHaveBeenCalledWith(dry);
        expect(shaper.connect).toHaveBeenCalledWith(wet);
        expect(wet.connect).toHaveBeenCalledWith(output);
        expect(dry.connect).toHaveBeenCalledWith(output);
    });

    it('sets the curve for the drive only when it crosses a step, and MIX as the two gains', () => {
        const { stage, ctx, nodes } = setup();
        const node = stage.acquire(ctx)!;
        const [, , shaper, dry, wet] = nodes;
        // `curveAt` makes a fresh view each call: the same curve is the same bytes of the one bank.
        const sameView = (got: unknown, step: number) => {
            const want = stage.curveAt(step)!;
            const view = got as Float32Array;
            expect(view.buffer).toBe(want.buffer);
            expect(view.byteOffset).toBe(want.byteOffset);
        };
        node.set(2, { drive: 0.4, mix: 0.25 });
        sameView(shaper.curve, 40);
        expect(dry.gain!.setValueAtTime).toHaveBeenLastCalledWith(0.75, 2);
        expect(wet.gain!.setValueAtTime).toHaveBeenLastCalledWith(0.25, 2);

        const first = shaper.curve;
        node.set(3, { drive: 0.404, mix: 1 }); // same step
        expect(shaper.curve).toBe(first);
        node.set(4, { drive: 0.9, mix: 0 });
        sameView(shaper.curve, 90);
        expect(dry.gain!.setValueAtTime).toHaveBeenLastCalledWith(1, 4);
        expect(wet.gain!.setValueAtTime).toHaveBeenLastCalledWith(0, 4);
    });

    it('is taken out of the graph on release, once', () => {
        const { stage, ctx, nodes } = setup();
        const node = stage.acquire(ctx)!;
        expect(node.alive).toBe(true);
        node.release();
        node.release();
        expect(node.alive).toBe(false);
        for (const n of nodes) expect(n.disconnect).toHaveBeenCalledTimes(1);
    });

    it('is reported, not thrown, when the context cannot make the nodes', () => {
        const { stage, ctx, rawCtx } = setup();
        rawCtx.createWaveShaper.mockImplementation(() => { throw new Error('closed context'); });
        expect(stage.acquire(ctx)).toBeNull();
        expect(stage.failure).toBe('WaveShaperNode creation failed: closed context');
    });
});

describe('dispose', () => {
    it('forgets the bank, so the next note bakes again', () => {
        const { stage, ctx, generate } = setup();
        stage.unavailableReason(ctx);
        expect(stage.isReady).toBe(true);
        stage.dispose();
        expect(stage.isReady).toBe(false);
        expect(stage.tableForDrive(0.4)).toBeNull();
        expect(stage.unavailableReason(ctx)).toBeNull();
        expect(generate).toHaveBeenCalledTimes(2);
        expect(GPU_DISTORTION_CURVE_COUNT * N).toBe(stage.curveAt(0)!.buffer.byteLength / 4);
    });
});
