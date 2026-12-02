// The WebGPU distortion's bridge (#1663): one bake of every drive step's curve, what
// it refuses to play, how a voice's node is wired and set, and when the stage says it
// is unavailable. The kernel itself — the WGSL against its f64 mirror, and a real
// WaveShaperNode against the bounce — is `tools/measure_gpu_distortion.mjs`'s, on a
// real adapter; here a fake GPU stands in for the device.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebGpuDistortion, GPU_DISTORTION_BAKE_TIMEOUT_MS, type DistortionGpu } from '../WebGpuDistortion';
import { distortionShader } from '../WebGpuDistortionShader';
import {
    GPU_DISTORTION_CURVE_COUNT,
    GPU_DISTORTION_DRIVE_STEPS,
    GPU_DISTORTION_MAX_GAIN,
    GPU_DISTORTION_TABLE_SIZE,
    gpuDistortionCurve,
} from '../backends/gpuDistortion';
import {
    makeFakeAudioContext,
    makeFakeGpu,
    stubGpuGlobals,
    type FakeGpuOptions,
} from '../../test/helpers/gpuDistortionFixture';

const N = GPU_DISTORTION_TABLE_SIZE;

function setup(opts: FakeGpuOptions = {}, gpuState: Partial<DistortionGpu> = {}) {
    const fake = makeFakeGpu(opts);
    const gpu: DistortionGpu = { isSupported: true, device: fake.device, ...gpuState };
    const clock = { t: 1000 };
    const stage = new WebGpuDistortion(gpu, () => clock.t);
    return { ...fake, gpu, stage, clock };
}

beforeEach(() => {
    stubGpuGlobals();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('the bake', () => {
    it('is one dispatch over every (sample, curve), one readback, and the buffers are given back', async () => {
        const { stage, dispatches, raw, buffers, written } = setup();
        expect(await stage.init()).toBeNull();
        expect(stage.isReady).toBe(true);

        expect(dispatches).toEqual([[Math.ceil(N / 64), GPU_DISTORTION_CURVE_COUNT]]);
        expect(raw.queue.submit).toHaveBeenCalledTimes(1);
        const uniforms = written[0] as Uint32Array;
        expect([...uniforms.slice(0, 3)]).toEqual([N, GPU_DISTORTION_CURVE_COUNT, GPU_DISTORTION_DRIVE_STEPS]);
        expect(buffers).toHaveLength(3);
        for (const b of buffers) expect(b.destroy).toHaveBeenCalledTimes(1);
        expect(buffers.find((b) => b.mapAsync.mock.calls.length)!.unmap).toHaveBeenCalledTimes(1);
    });

    it('compiles the shader behind a validation error scope, once', async () => {
        const { stage, raw } = setup();
        await stage.init();
        await stage.init();
        expect(raw.pushErrorScope).toHaveBeenCalledWith('validation');
        expect(raw.popErrorScope).toHaveBeenCalledTimes(1);
        expect(raw.createShaderModule).toHaveBeenCalledTimes(1);
        expect(raw.createShaderModule.mock.calls[0][0].code).toBe(distortionShader());
    });

    it('serves the baked curves: the table for a drive is that drive\'s curve', async () => {
        const { stage } = setup();
        await stage.init();
        for (const drive of [0, 0.4, 0.73, 1]) {
            const table = stage.tableForDrive(drive)!;
            expect(table).toHaveLength(N);
            const want = gpuDistortionCurve(Math.round(drive * 100) / 100);
            expect(Array.from(table)).toEqual(Array.from(want));
        }
        // A view into the one bank: nothing is copied per note.
        expect(stage.curveAt(10)!.buffer).toBe(stage.curveAt(90)!.buffer);
        expect(stage.curveAt(-5)).toEqual(stage.curveAt(0));
        expect(stage.curveAt(500)).toEqual(stage.curveAt(100));
    });

    it('concurrent callers share one bake', async () => {
        const { stage, raw } = setup();
        const results = await Promise.all([stage.init(), stage.init(), stage.whenReady()]);
        expect(results).toEqual([null, null, null]);
        expect(raw.createShaderModule).toHaveBeenCalledTimes(1);
    });

    it('reports the shader or pipeline the GPU rejected, and plays nothing', async () => {
        const { stage, buffers } = setup({ validationError: "'filter' is a reserved keyword" });
        const reason = await stage.init();
        expect(reason).toContain("the distortion shader or pipeline is invalid: 'filter' is a reserved keyword");
        expect(stage.isReady).toBe(false);
        expect(stage.tableForDrive(0.4)).toBeNull();
        for (const b of buffers) expect(b.destroy).toHaveBeenCalled();
    });

    it('refuses a bank that would loop silence, NaN or an overload into the speakers', async () => {
        const silent = setup({ corrupt: (bank) => bank.fill(0) });
        expect(await silent.stage.init()).toContain('does not reach full scale');

        const nan = setup({ corrupt: (bank) => { bank[5000] = NaN; } });
        expect(await nan.stage.init()).toContain('non-finite');

        const loud = setup({ corrupt: (bank) => { bank[5000] = 4; } });
        expect(await loud.stage.init()).toContain('outside ±1');
        for (const s of [silent, nan, loud]) expect(s.stage.isReady).toBe(false);
    });

    it('turns a readback that throws into a reason, not a crash', async () => {
        const { stage } = setup({ mapError: new Error('device lost') });
        expect(await stage.init()).toBe('the GPU bake threw: device lost');
        expect(stage.failure).toContain('device lost');
    });

    it('declines a device whose buffer limits cannot hold the bank', async () => {
        const { stage, raw } = setup({ limits: { maxStorageBufferBindingSize: 1024, maxBufferSize: 1024 } });
        expect(await stage.init()).toContain('exceeds this device\'s buffer limits');
        expect(raw.createShaderModule).not.toHaveBeenCalled();
    });

    it('is unavailable, with the reason, when WebGPU is', async () => {
        const { stage } = setup({}, { isSupported: false, device: null });
        expect(await stage.init()).toContain('WebGPU is unavailable');
        const { ctx } = makeFakeAudioContext();
        expect(stage.unavailableReason(ctx)).toContain('WebGPU is unavailable');
        expect(stage.acquire(ctx)).toBeNull();
    });
});

describe('what a voice sees', () => {
    it('is unavailable until the bake lands, kicking it off, then available', async () => {
        const { stage, raw } = setup();
        const { ctx } = makeFakeAudioContext();
        expect(stage.unavailableReason(ctx)).toContain('still baking'); // starts the bake
        expect(stage.unavailableReason(ctx)).toContain('still baking'); // not a second one
        expect(await stage.whenReady()).toBeNull();
        expect(raw.createShaderModule).toHaveBeenCalledTimes(1);
        expect(stage.unavailableReason(ctx)).toBeNull();
        expect(stage.acquire(ctx)).not.toBeNull();
    });

    it('works on an offline context too: a baked table does not belong to one AudioContext', async () => {
        const { stage } = setup();
        await stage.init();
        const a = makeFakeAudioContext();
        const b = makeFakeAudioContext();
        expect(stage.acquire(a.ctx)).not.toBeNull();
        expect(stage.acquire(b.ctx)).not.toBeNull();
    });

    it('remembers a failed bake for a moment, then tries again', async () => {
        const { stage, raw, clock } = setup({ validationError: 'bad shader' });
        const { ctx } = makeFakeAudioContext();
        await stage.init();
        expect(stage.unavailableReason(ctx)).toContain('bad shader');
        expect(stage.unavailableReason(ctx)).toContain('bad shader');
        expect(raw.createShaderModule).toHaveBeenCalledTimes(1);

        clock.t += WebGpuDistortion.RETRY_AFTER_MS + 1;
        expect(stage.unavailableReason(ctx)).toContain('still baking'); // the retry
        await stage.whenReady();
        expect(raw.createShaderModule).toHaveBeenCalledTimes(2);
    });

    it('says why once per cause on the console, not once per note', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { stage } = setup({}, { isSupported: false, device: null });
        const { ctx } = makeFakeAudioContext();
        await stage.init();
        for (let i = 0; i < 20; i++) stage.unavailableReason(ctx);
        expect(warn.mock.calls.filter((c) => String(c[0]).includes('[WebGpuDistortion]'))).toHaveLength(1);
    });

    it('a bounce waits for a slow GPU, but not forever', async () => {
        vi.useFakeTimers();
        const { stage } = setup({ hang: true });
        const pending = stage.whenReady();
        await vi.advanceTimersByTimeAsync(GPU_DISTORTION_BAKE_TIMEOUT_MS + 1);
        expect(await pending).toContain(`did not finish in ${GPU_DISTORTION_BAKE_TIMEOUT_MS} ms`);
    });

    it('dispose drops the bank, and a bake running at the time does not bring it back', async () => {
        const { stage } = setup();
        const baking = stage.init();
        stage.dispose();
        expect(await baking).toContain('disposed');
        expect(stage.isReady).toBe(false);

        const second = setup();
        await second.stage.init();
        second.stage.dispose();
        expect(second.stage.isReady).toBe(false);
        expect(second.stage.tableForDrive(0.4)).toBeNull();
    });
});

describe('a voice\'s node', () => {
    async function node() {
        const s = setup();
        await s.stage.init();
        const c = makeFakeAudioContext();
        const n = s.stage.acquire(c.ctx)!;
        const [input, output, shaper, dry, wet] = c.nodes;
        return { ...s, ...c, n, input, output, shaper, dry, wet };
    }

    it('is input → shaper → wet → output in parallel with input → dry → output, on a shaper with no oversampling', async () => {
        const { n, input, output, shaper, dry, wet } = await node();
        expect(n.input).toBe(input);
        expect(n.output).toBe(output);
        expect(shaper.oversample).toBe('none');
        expect(input.connect).toHaveBeenCalledWith(shaper);
        expect(shaper.connect).toHaveBeenCalledWith(wet);
        expect(wet.connect).toHaveBeenCalledWith(output);
        expect(input.connect).toHaveBeenCalledWith(dry);
        expect(dry.connect).toHaveBeenCalledWith(output);
    });

    it('plays the baked curve for the drive, and sets MIX as the two gains at the note time', async () => {
        const { n, stage, shaper, dry, wet } = await node();
        n.set(2.5, { drive: 0.4, mix: 0.7 });
        expect(Array.from(shaper.curve!)).toEqual(Array.from(stage.tableForDrive(0.4)!));
        expect(dry.gain!.setValueAtTime).toHaveBeenCalledWith(expect.closeTo(0.3, 12), 2.5);
        expect(wet.gain!.setValueAtTime).toHaveBeenCalledWith(0.7, 2.5);
    });

    it('MIX 0 and MIX 1 are the two gains at exactly 0 / 1', async () => {
        const { n, dry, wet } = await node();
        n.set(0, { drive: 0.4, mix: 0 });
        expect(dry.gain!.setValueAtTime).toHaveBeenLastCalledWith(1, 0);
        expect(wet.gain!.setValueAtTime).toHaveBeenLastCalledWith(0, 0);
        n.set(1, { drive: 0.4, mix: 1 });
        expect(dry.gain!.setValueAtTime).toHaveBeenLastCalledWith(0, 1);
        expect(wet.gain!.setValueAtTime).toHaveBeenLastCalledWith(1, 1);
    });

    it('swaps the curve only when the drive crosses a step, and clamps a stray knob', async () => {
        const { n, stage, shaper } = await node();
        const assigned: unknown[] = [];
        Object.defineProperty(shaper, 'curve', { get: () => assigned.at(-1) ?? null, set: (v) => assigned.push(v) });
        n.set(0, { drive: 0.4, mix: 1 });
        n.set(1, { drive: 0.404, mix: 0.5 }); // the same step
        expect(assigned).toHaveLength(1);
        n.set(2, { drive: 0.9, mix: 1 });
        expect(assigned).toHaveLength(2);
        expect(Array.from(assigned[1] as Float32Array)).toEqual(Array.from(stage.curveAt(90)!));
        n.set(3, { drive: 9, mix: 1 });
        expect(Array.from(assigned[2] as Float32Array)).toEqual(Array.from(stage.curveAt(100)!));
    });

    it('release takes every node out of the graph, once', async () => {
        const { n, input, output, shaper, dry, wet } = await node();
        expect(n.alive).toBe(true);
        n.release();
        n.release();
        expect(n.alive).toBe(false);
        for (const x of [input, output, shaper, dry, wet]) expect(x.disconnect).toHaveBeenCalledTimes(1);
    });

    it('a node that cannot be built says why and is not handed out', async () => {
        const s = setup();
        await s.stage.init();
        const c = makeFakeAudioContext();
        c.raw.createWaveShaper.mockImplementation(() => { throw new Error('no shaper'); });
        expect(s.stage.acquire(c.ctx)).toBeNull();
        expect(s.stage.failure).toBe('WaveShaperNode creation failed: no shaper');
    });
});

describe('the shader', () => {
    it('uses no reserved WGSL word as an identifier', () => {
        const src = distortionShader().replace(/\/\/.*$/gm, '');
        const RESERVED = new Set((
            'NULL Self abstract active alignas alignof as asm asm_fragment async attribute auto await become binding_array cast ' +
            'catch class co_await co_return co_yield coherent column_major common compile compile_fragment concept const_cast ' +
            'consteval constexpr constinit crate debugger decltype delete demote demote_to_helper do dynamic_cast enum explicit ' +
            'export extends extern external fallthrough filter final finally friend from fxgroup get goto groupshared highp impl ' +
            'implements import inline instanceof interface layout lowp macro macro_rules match mediump meta mod module move mut ' +
            'mutable namespace new nil noexcept noinline nointerpolation noperspective null nullptr of operator package packoffset ' +
            'partition pass patch pixelfragment precise precision premerge priv protected pub public readonly ref regardless ' +
            'register reinterpret_cast require resource restrict self set shared sizeof smooth snorm static static_assert ' +
            'static_cast std subroutine super target template this thread_local throw trait try type typedef typeid typename ' +
            'typeof union unless unorm unsafe unsized use using varying virtual volatile wgsl where with writeonly yield'
        ).split(/\s+/));
        const used = new Set(src.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
        expect([...used].filter((w) => RESERVED.has(w))).toEqual([]);
    });

    it('has the gain law of the curve it mirrors, and a single compute entry point', () => {
        const src = distortionShader();
        expect(src).toContain(`const MAX_GAIN: f32 = ${GPU_DISTORTION_MAX_GAIN.toFixed(1)};`);
        expect(src.match(/@compute/g)).toHaveLength(1);
        expect(src).toContain('fn main(');
        expect(src).toContain('@workgroup_size(64)');
    });
});
