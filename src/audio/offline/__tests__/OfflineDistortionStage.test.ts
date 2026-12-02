// The bounce side of the "WASM OSC distortion" (#1663): a note whose part selects it
// is shaped by the stage's own module on the bounce thread; when it cannot be, the
// note renders undistorted and the reason is reported once — never silently.

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
    acquireOfflineDistortionKernel,
    createTableDistortionKernel,
    distortNoteOffline,
    resetOfflineDistortionReportsForTests,
    type OfflineDistortionKernel,
} from '../OfflineDistortionStage';
import { setWamDistortion, type WamDistortion } from '../../../engines/WamDistortion';
import { setRustDistortion } from '../../../engines/RustDistortion';
import { setDwgsDistortion } from '../../../engines/DwgsDistortion';
import { setGpuDistortion } from '../../../engines/distortionStages';
import { WebGpuDistortion } from '../../../engines/WebGpuDistortion';
import { gpuDistortionCurve, gpuDistortionShape, readDistortionTable } from '../../../engines/backends/gpuDistortion';
import { makeFakeGpu, stubGpuGlobals } from '../../../test/helpers/gpuDistortionFixture';
import { engineDegradationStore } from '../../../stores/engineDegradationStore';
import { distortionSourceIssueId } from '../../../engines/backends/distortionSource';

let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
    resetOfflineDistortionReportsForTests();
    engineDegradationStore.clear(distortionSourceIssueId('wam'));
    engineDegradationStore.clear(distortionSourceIssueId('rust'));
    engineDegradationStore.clear(distortionSourceIssueId('dwgs'));
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    setWamDistortion(null);
    setRustDistortion(null);
    setDwgsDistortion(null);
    setGpuDistortion(null);
    engineDegradationStore.clear(distortionSourceIssueId('wam'));
    engineDegradationStore.clear(distortionSourceIssueId('rust'));
    engineDegradationStore.clear(distortionSourceIssueId('dwgs'));
    engineDegradationStore.clear(distortionSourceIssueId('webgpu'));
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const reports = () => warn.mock.calls.filter((c) => String(c[0]).includes('[DistortionSourceFallback]'));

describe('acquireOfflineDistortionKernel', () => {
    it('is null, and quiet, when the part has no distortion', async () => {
        expect(await acquireOfflineDistortionKernel({})).toBeNull();
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'none' })).toBeNull();
        expect(reports()).toHaveLength(0);
    });

    it('is null and reported once, with "(offline render)", when the engine was never initialised', async () => {
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'wam' })).toBeNull();
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'wam' })).toBeNull();
        expect(reports()).toHaveLength(1);
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('wam'));
        expect(issue?.reason).toContain('audio engine not initialized (offline render)');
    });

    it('reports the module\'s own load failure', async () => {
        setWamDistortion({
            loadOfflineModule: () => Promise.resolve({ module: null, bytes: 0, reason: 'wamFilter.wasm fetch HTTP 404 (x)', unsupported: false }),
        } as unknown as WamDistortion);
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'wam' })).toBeNull();
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))?.reason).toContain('HTTP 404');
    });

    it('reports a module that compiles but is not the distortion kernel (an old build)', async () => {
        const empty = new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
        setWamDistortion({
            loadOfflineModule: () => Promise.resolve({ module: empty, bytes: 8, reason: null, unsupported: false }),
        } as unknown as WamDistortion);
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'wam' })).toBeNull();
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))?.reason).toContain('missing its distortion exports');
    });

    it('asks the stage of the part\'s own source, and reports a Rust failure as Rust', async () => {
        const load = vi.fn(() => Promise.resolve({ module: null, bytes: 0, reason: 'rust_osc.wasm fetch HTTP 404', unsupported: false }));
        setWamDistortion({ loadOfflineModule: () => Promise.reject(new Error('the WAM stage must not be asked')), spec: { moduleName: 'wamFilter.wasm' } } as unknown as WamDistortion);
        setRustDistortion({ loadOfflineModule: load, spec: { moduleName: 'rust_osc.wasm' } } as unknown as Parameters<typeof setRustDistortion>[0]);

        expect(await acquireOfflineDistortionKernel({ distortionSource: 'rust' })).toBeNull();
        expect(load).toHaveBeenCalledTimes(1);
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('rust'));
        expect(issue).toMatchObject({ requestedBackend: 'Rust' });
        expect(issue?.reason).toContain('rust_osc.wasm fetch HTTP 404 (offline render)');
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))).toBeUndefined();
    });

    it('asks the DWGS stage for a DWGS part, and reports its failure as DWGS', async () => {
        const load = vi.fn(() => Promise.resolve({ module: null, bytes: 0, reason: 'dwgs_osc.wasm fetch HTTP 500', unsupported: false }));
        setDwgsDistortion({ loadOfflineModule: load, spec: { moduleName: 'dwgs_osc.wasm' } } as unknown as Parameters<typeof setDwgsDistortion>[0]);

        expect(await acquireOfflineDistortionKernel({ distortionSource: 'dwgs' }, 44100)).toBeNull();
        expect(load).toHaveBeenCalledTimes(1);
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('dwgs'));
        expect(issue).toMatchObject({ requestedBackend: 'DWGS' });
        expect(issue?.reason).toContain('dwgs_osc.wasm fetch HTTP 500 (offline render)');
    });

    it('says once per source and cause: the same reason for both sources is two reports', async () => {
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'rust' })).toBeNull();
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'rust' })).toBeNull();
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'wam' })).toBeNull();
        expect(reports()).toHaveLength(2);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('rust'))?.reason).toContain('audio engine not initialized');
    });

    it('reports a load that throws', async () => {
        setWamDistortion({
            loadOfflineModule: () => Promise.reject(new Error('network down')),
        } as unknown as WamDistortion);
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'wam' })).toBeNull();
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))?.reason).toContain('module load threw: network down');
    });
});

describe('distortNoteOffline', () => {
    function recordingKernel() {
        const calls: Array<{ offset: number; frames: number }> = [];
        const configured: Array<[number, number]> = [];
        const kernel: OfflineDistortionKernel = {
            maxFrames: 1024,
            configure(drive, mix) { configured.push([drive, mix]); return true; },
            process(input, output, offset, frames) {
                calls.push({ offset, frames });
                for (let i = 0; i < frames; i++) output[offset + i] = input[offset + i] * 2;
            },
        };
        return { kernel, calls, configured };
    }

    it('configures once with the clamped knobs and runs 128-frame quanta, like the processor', () => {
        const { kernel, calls, configured } = recordingKernel();
        const samples = new Float32Array(300).fill(0.25);
        const out = distortNoteOffline({ kernel, samples, params: { distortionDrive: 3, distortionMix: 0.5 } });
        expect(configured).toEqual([[1, 0.5]]);
        expect(calls).toEqual([{ offset: 0, frames: 128 }, { offset: 128, frames: 128 }, { offset: 256, frames: 44 }]);
        expect(out).toHaveLength(300);
        expect(out[299]).toBe(0.5);
        expect(samples[0]).toBe(0.25); // the input is not modified
    });

    it('applies the defaults for a part that never set its knobs', () => {
        const { kernel, configured } = recordingKernel();
        distortNoteOffline({ kernel, samples: new Float32Array(10), params: {} });
        expect(configured).toEqual([[0.4, 1]]);
    });
});

describe('the WebGPU table, offline', () => {
    async function bakedStage() {
        stubGpuGlobals();
        const fake = makeFakeGpu();
        const stage = new WebGpuDistortion({ isSupported: true, device: fake.device });
        await stage.init();
        setGpuDistortion(stage);
        return stage;
    }

    const sine = (n: number, amp = 0.9) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * i * 5) / n));

    it('is a kernel over the baked table once the GPU has baked it: no module, no worklet', async () => {
        await bakedStage();
        const kernel = await acquireOfflineDistortionKernel({ distortionSource: 'webgpu' });
        expect(kernel).not.toBeNull();
        expect(reports()).toHaveLength(0);
    });

    it('waits for a bake that is still running (a bounce can wait for the GPU; a note cannot)', async () => {
        stubGpuGlobals();
        const fake = makeFakeGpu();
        const stage = new WebGpuDistortion({ isSupported: true, device: fake.device });
        setGpuDistortion(stage); // not baked yet
        const kernel = await acquireOfflineDistortionKernel({ distortionSource: 'webgpu' });
        expect(kernel).not.toBeNull();
        expect(stage.isReady).toBe(true);
    });

    it('is null and reported once, as a GPU degradation, when the engine was never initialised', async () => {
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'webgpu' })).toBeNull();
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'webgpu' })).toBeNull();
        expect(reports()).toHaveLength(1);
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('webgpu'));
        expect(issue).toMatchObject({ requestedBackend: 'WebGPU', category: 'gpu' });
        expect(issue?.reason).toContain('audio engine not initialized (offline render)');
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))).toBeUndefined();
    });

    it('reports the GPU\'s own reason when it cannot bake', async () => {
        stubGpuGlobals();
        setGpuDistortion(new WebGpuDistortion({ isSupported: false, device: null }));
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'webgpu' })).toBeNull();
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('webgpu'))?.reason)
            .toContain('WebGPU is unavailable (no adapter, or the device was lost) (offline render)');
    });

    it('reports a bake that throws', async () => {
        setGpuDistortion({ whenReady: () => Promise.reject(new Error('device exploded')) } as unknown as WebGpuDistortion);
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'webgpu' })).toBeNull();
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('webgpu'))?.reason).toContain('the GPU bake threw: device exploded');
    });

    it('plays the baked curve for the part\'s drive: the note comes out as the table says, within ±1', async () => {
        await bakedStage();
        const kernel = (await acquireOfflineDistortionKernel({ distortionSource: 'webgpu' }))!;
        const samples = sine(2048);
        const out = distortNoteOffline({ kernel, samples, params: { distortionDrive: 0.8, distortionMix: 1 } });
        const curve = gpuDistortionCurve(0.8);
        for (let i = 0; i < samples.length; i++) {
            expect(out[i]).toBeCloseTo(readDistortionTable(curve, samples[i]), 6);
            expect(Math.abs(out[i])).toBeLessThanOrEqual(1);
        }
        // and it is the curve the formula names, to the table's resolution
        const x = samples[300];
        expect(out[300]).toBeCloseTo(gpuDistortionShape(x, 0.8), 4);
    });

    it('MIX 0 is the dry note exactly, and MIX moves between dry and the table', async () => {
        await bakedStage();
        const kernel = (await acquireOfflineDistortionKernel({ distortionSource: 'webgpu' }))!;
        const samples = sine(1024);
        expect(Array.from(distortNoteOffline({ kernel, samples, params: { distortionDrive: 0.9, distortionMix: 0 } }))).toEqual(Array.from(samples));
        const wet = distortNoteOffline({ kernel, samples, params: { distortionDrive: 0.9, distortionMix: 1 } });
        const half = distortNoteOffline({ kernel, samples, params: { distortionDrive: 0.9, distortionMix: 0.5 } });
        for (const i of [100, 300, 700]) expect(half[i]).toBeCloseTo((samples[i] + wet[i]) / 2, 6);
    });

    it('more drive squares the note off more', async () => {
        await bakedStage();
        const kernel = (await acquireOfflineDistortionKernel({ distortionSource: 'webgpu' }))!;
        const samples = sine(2048, 0.3);
        const rms = (a: Float32Array) => Math.sqrt(a.reduce((acc, v) => acc + v * v, 0) / a.length);
        const lo = rms(distortNoteOffline({ kernel, samples, params: { distortionDrive: 0.1, distortionMix: 1 } }));
        const hi = rms(distortNoteOffline({ kernel, samples, params: { distortionDrive: 0.9, distortionMix: 1 } }));
        // A 0.3 sine is 0.21 RMS; the curve is normalised to full scale, so even a low drive thickens it,
        // and a high one approaches a square wave (RMS 1).
        expect(lo).toBeGreaterThan(rms(samples) * 2);
        expect(hi).toBeGreaterThan(lo);
        expect(hi).toBeGreaterThan(0.9);
    });
});

describe('createTableDistortionKernel', () => {
    const table = Float32Array.from([-1, -0.5, 0, 0.5, 1]);

    it('refuses to configure when the drive has no table, and passes the dry signal until it is configured', () => {
        const none = createTableDistortionKernel(() => null);
        expect(none.configure(0.4, 1)).toBe(false);
        const out = new Float32Array(3);
        none.process(Float32Array.from([0.1, -0.2, 0.3]), out, 0, 3);
        expect(Array.from(out)).toEqual([expect.closeTo(0.1, 6), expect.closeTo(-0.2, 6), expect.closeTo(0.3, 6)]);
    });

    it('reads the table with the interpolation a WaveShaperNode uses, over any slice of the buffer', () => {
        const kernel = createTableDistortionKernel(() => table);
        expect(kernel.configure(0.4, 1)).toBe(true);
        const input = Float32Array.from([0, 0.25, 0.5, 5, -5]);
        const out = new Float32Array(5);
        kernel.process(input, out, 1, 3); // offset 1, three frames: untouched around it
        expect(out[0]).toBe(0);
        expect(out[1]).toBeCloseTo(0.25, 6);
        expect(out[2]).toBeCloseTo(0.5 * 0.5 + 0.5 * 0.5, 6);
        expect(out[3]).toBe(1); // clamps to the table's end
        expect(out[4]).toBe(0);
    });

    it('a stray NaN or Infinity is silence, not a poisoned signal path', () => {
        const kernel = createTableDistortionKernel(() => table);
        kernel.configure(0.4, 1);
        const out = new Float32Array(3);
        kernel.process(Float32Array.from([NaN, Infinity, -Infinity]), out, 0, 3);
        expect(Array.from(out)).toEqual([0, 0, 0]);
    });
});
