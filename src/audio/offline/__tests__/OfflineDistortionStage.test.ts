// The bounce side of the "WASM OSC distortion" (#1663): a note whose part selects it
// is shaped by the stage's own module on the bounce thread; when it cannot be, the
// note renders undistorted and the reason is reported once — never silently.

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
    acquireOfflineDistortionKernel,
    distortNoteOffline,
    resetOfflineDistortionReportsForTests,
    type OfflineDistortionKernel,
} from '../OfflineDistortionStage';
import { setWamDistortion, type WamDistortion } from '../../../engines/WamDistortion';
import { setRustDistortion } from '../../../engines/RustDistortion';
import { setDwgsDistortion } from '../../../engines/DwgsDistortion';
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
    engineDegradationStore.clear(distortionSourceIssueId('wam'));
    engineDegradationStore.clear(distortionSourceIssueId('rust'));
    engineDegradationStore.clear(distortionSourceIssueId('dwgs'));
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
