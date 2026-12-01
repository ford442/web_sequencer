// The bounce side of the post-filter distortions (#1663), "WASM OSC" and "C++ OSC": a
// note whose part selects one is shaped by that stage's own module on the bounce
// thread; when it cannot be, the note renders undistorted and the reason is reported
// once per source — never silently.

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
    acquireOfflineDistortionKernel,
    distortNoteOffline,
    resetOfflineDistortionReportsForTests,
    type OfflineDistortionKernel,
} from '../OfflineDistortionStage';
import { setWamDistortion, type WamDistortion } from '../../../engines/WamDistortion';
import { setCppDistortion, type CppDistortion } from '../../../engines/CppDistortion';
import { engineDegradationStore } from '../../../stores/engineDegradationStore';
import { distortionSourceIssueId } from '../../../engines/backends/distortionSource';

let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
    resetOfflineDistortionReportsForTests();
    engineDegradationStore.clear(distortionSourceIssueId('wam'));
    engineDegradationStore.clear(distortionSourceIssueId('cpp'));
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    setWamDistortion(null);
    setCppDistortion(null);
    engineDegradationStore.clear(distortionSourceIssueId('wam'));
    engineDegradationStore.clear(distortionSourceIssueId('cpp'));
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

    it('reports a load that throws', async () => {
        setWamDistortion({
            loadOfflineModule: () => Promise.reject(new Error('network down')),
        } as unknown as WamDistortion);
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'wam' })).toBeNull();
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))?.reason).toContain('module load threw: network down');
    });
});

describe('acquireOfflineDistortionKernel: the C++ OSC source', () => {
    const empty = () => new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));

    it('asks the C++ stage, not the WASM OSC one, and reports under its own id and label', async () => {
        const wamLoad = vi.fn();
        setWamDistortion({ loadOfflineModule: wamLoad } as unknown as WamDistortion);
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'cpp' })).toBeNull(); // no C++ stage yet
        expect(wamLoad).not.toHaveBeenCalled();
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('cpp'));
        expect(issue).toMatchObject({ requestedBackend: 'C++ OSC', subsystem: 'distortion' });
        expect(issue?.reason).toContain('audio engine not initialized (offline render)');
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))).toBeUndefined();
    });

    it('reports the module\'s own load failure, naming cpp_osc.wasm', async () => {
        setCppDistortion({
            spec: { moduleName: 'cpp_osc.wasm' },
            loadOfflineModule: () => Promise.resolve({ module: null, bytes: 0, reason: null, unsupported: false }),
        } as unknown as CppDistortion);
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'cpp' })).toBeNull();
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('cpp'))?.reason).toContain('cpp_osc.wasm unavailable');
    });

    it('reports a module that compiles but has no cdst_* exports (an old build), once', async () => {
        setCppDistortion({
            spec: { moduleName: 'cpp_osc.wasm' },
            loadOfflineModule: () => Promise.resolve({ module: empty(), bytes: 8, reason: null, unsupported: false }),
        } as unknown as CppDistortion);
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'cpp' })).toBeNull();
        expect(await acquireOfflineDistortionKernel({ distortionSource: 'cpp' })).toBeNull();
        expect(reports()).toHaveLength(1);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('cpp'))?.reason).toContain('cdst_* exports');
    });

    it('says each source\'s failure once: the same reason for WASM OSC is news again', async () => {
        const down = { loadOfflineModule: () => Promise.reject(new Error('network down')) };
        setWamDistortion(down as unknown as WamDistortion);
        setCppDistortion({ spec: { moduleName: 'cpp_osc.wasm' }, ...down } as unknown as CppDistortion);
        await acquireOfflineDistortionKernel({ distortionSource: 'cpp' });
        await acquireOfflineDistortionKernel({ distortionSource: 'wam' });
        await acquireOfflineDistortionKernel({ distortionSource: 'cpp' });
        await acquireOfflineDistortionKernel({ distortionSource: 'wam' });
        expect(reports()).toHaveLength(2);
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
