// The post-filter "WASM OSC" distortion on Voice (#1663):
//
//   - it is chosen apart from the oscillator and from the filter source: every filter's
//     output joins one bus, and that bus feeds the envelope gain directly (no distortion)
//     or through the distortion node (the wasm kernel's waveshaper);
//   - drive / mix reach the node, clamped;
//   - if it cannot run, the graph-native "JS" distortion plays instead and says so —
//     once per cause, in the degradation store — and recovers when it works again;
//   - nothing about it disturbs the filter routing.

import { describe, expect, it, vi } from 'vitest';
import { Voice } from '../VoiceManager';
import { distortionSourceIssueId, DEFAULT_DISTORTION_DRIVE } from '../backends/distortionSource';
import { nativeDistortionCurve } from '../backends/nativeDistortion';
import { setWamDistortion, type WamDistortion, type WamDistortionNode } from '../WamDistortion';
import { setRustDistortion } from '../RustDistortion';
import { setDwgsDistortion } from '../DwgsDistortion';
import { setCppDistortion } from '../CppDistortion';
import { setGpuDistortion, setPyodideDistortion } from '../distortionStages';
import type { ActiveDistortionSource } from '../backends/distortionSource';
import { engineDegradationStore } from '../../stores/engineDegradationStore';
import type { SynthParams } from '../../types';
import {
    BASE,
    makeContext,
    StubTable,
    install,
    makeWamFilter,
    makeStageFilter,
    registerFilterSourceHooks,
    type MockNode,
} from './voiceFilterHarness';
import { afterEach } from 'vitest';

registerFilterSourceHooks();

afterEach(() => {
    setWamDistortion(null);
    setRustDistortion(null);
    setDwgsDistortion(null);
    setCppDistortion(null);
    setGpuDistortion(null);
    setPyodideDistortion(null);
    engineDegradationStore.clear(distortionSourceIssueId('wam'));
    engineDegradationStore.clear(distortionSourceIssueId('rust'));
    engineDegradationStore.clear(distortionSourceIssueId('dwgs'));
    engineDegradationStore.clear(distortionSourceIssueId('cpp'));
    engineDegradationStore.clear(distortionSourceIssueId('webgpu'));
    engineDegradationStore.clear(distortionSourceIssueId('pyodide'));
    engineDegradationStore.clear(distortionSourceIssueId('native'));
});

function makeDistortion(
    opts: { unavailable?: string | null; acquireFails?: boolean } = {},
    source: ActiveDistortionSource = 'wam',
) {
    const made: Array<{ input: MockNode; output: MockNode; set: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }> = [];
    const node = { name: `${source}distortion`, connect: vi.fn(), disconnect: vi.fn() } as MockNode;
    const stage = {
        failure: null as string | null,
        unavailableReason: vi.fn(() => opts.unavailable ?? null),
        acquire: vi.fn(() => {
            if (opts.acquireFails) {
                stage.failure = 'AudioWorkletNode creation failed: boom';
                return null;
            }
            const d = { input: node, output: node, set: vi.fn(), release: vi.fn(), alive: true };
            made.push(d);
            return d as unknown as WamDistortionNode;
        }),
    };
    if (source === 'rust') setRustDistortion(stage as unknown as Parameters<typeof setRustDistortion>[0]);
    else if (source === 'dwgs') setDwgsDistortion(stage as unknown as Parameters<typeof setDwgsDistortion>[0]);
    else if (source === 'cpp') setCppDistortion(stage as unknown as Parameters<typeof setCppDistortion>[0]);
    else if (source === 'webgpu') setGpuDistortion(stage as unknown as Parameters<typeof setGpuDistortion>[0]);
    else if (source === 'pyodide') setPyodideDistortion(stage as unknown as Parameters<typeof setPyodideDistortion>[0]);
    else setWamDistortion(stage as unknown as WamDistortion);
    return { stage, made, node };
}

const out = { connect: vi.fn() } as unknown as AudioNode;
const note = (p: Partial<SynthParams>): SynthParams => ({ ...BASE, waveform: 'wam-saw', ...p });

function voice() {
    install(new StubTable('wam'), new StubTable('js'));
    const g = makeContext();
    return { g, v: new Voice(g.ctx, out) };
}

describe('distortionSource: none (the default)', () => {
    it('leaves the bus straight into the envelope gain: no node is asked for', () => {
        const d = makeDistortion();
        const { g, v } = voice();
        v.startNote(note({}), 'C4', 0);
        expect(d.stage.acquire).not.toHaveBeenCalled();
        expect(g.distBus().connect).toHaveBeenCalledTimes(1); // the constructor's wire to the envelope gain
        expect(g.distBus().connect).toHaveBeenCalledWith(g.envGain());
        expect(g.distBus().disconnect).not.toHaveBeenCalled();
    });

    it('the native filter reaches the distortion bus, which reaches the envelope gain', () => {
        makeDistortion();
        const { g } = voice();
        expect(g.biquad().connect).toHaveBeenCalledWith(g.distBus());
    });
});

describe('distortionSource: wam', () => {
    it('routes bus → distortion → envelope gain, and schedules drive / mix at the note time', () => {
        const d = makeDistortion();
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'wam', distortionDrive: 0.7, distortionMix: 0.5 }), 'C4', 1.5);

        expect(d.stage.acquire).toHaveBeenCalledTimes(1);
        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain());
        expect(g.distBus().connect).toHaveBeenCalledWith(d.node);
        expect(d.node.connect).toHaveBeenCalledWith(g.envGain());
        expect(d.made[0].set).toHaveBeenCalledWith(1.5, { drive: 0.7, mix: 0.5 });
    });

    it('defaults and clamps its knobs', () => {
        const d = makeDistortion();
        const { v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        expect(d.made[0].set).toHaveBeenLastCalledWith(0, { drive: DEFAULT_DISTORTION_DRIVE, mix: 1 });
        v.startNote(note({ distortionSource: 'wam', distortionDrive: 4, distortionMix: -1 }), 'D4', 1);
        expect(d.made[0].set).toHaveBeenLastCalledWith(1, { drive: 1, mix: 0 });
    });

    it('is independent of the filter source: after the native filter and after a wasm filter alike', () => {
        const d = makeDistortion();
        const f = makeWamFilter();
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        expect(g.biquad().connect).toHaveBeenCalledWith(g.distBus());
        expect(d.node.connect).toHaveBeenCalledWith(g.envGain());

        v.startNote(note({ distortionSource: 'wam', filterSource: 'wam' }), 'D4', 1);
        expect(f.node.connect).toHaveBeenCalledWith(g.distBus());
        expect(d.stage.acquire).toHaveBeenCalledTimes(1); // the same node, kept
    });

    it('is independent of the oscillator: a live worklet host, a table host, the JS fallback', () => {
        for (const waveform of ['wam-saw', 'rust-saw', 'sawtooth'] as const) {
            const d = makeDistortion();
            const { g, v } = voice();
            v.startNote(note({ waveform, distortionSource: 'wam' }), 'C4', 0);
            expect(d.node.connect, waveform).toHaveBeenCalledWith(g.envGain());
        }
    });

    it('works after a table filter too (WebGPU / Pyodide tables join the same bus)', () => {
        const d = makeDistortion();
        makeStageFilter('dwgs');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'wam', filterSource: 'dwgs' }), 'C4', 0);
        expect(g.distBus().connect).toHaveBeenCalledWith(d.node);
    });

    it('gives the node back and restores the direct wire when a later note turns it off', () => {
        const d = makeDistortion();
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        v.startNote(note({ distortionSource: 'none' }), 'D4', 1);

        expect(d.made[0].release).toHaveBeenCalledTimes(1);
        expect(g.distBus().disconnect).toHaveBeenCalledWith(d.node);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(g.envGain());
    });

    it('keeps the node across notes that keep it (no churn per note)', () => {
        const d = makeDistortion();
        const { v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        v.startNote(note({ distortionSource: 'wam', distortionDrive: 0.9 }), 'D4', 1);
        expect(d.stage.acquire).toHaveBeenCalledTimes(1);
        expect(d.made[0].release).not.toHaveBeenCalled();
        expect(d.made[0].set).toHaveBeenLastCalledWith(1, { drive: 0.9, mix: 1 });
    });
});

describe('distortionSource: rust', () => {
    it('routes bus → Rust distortion → envelope gain with the same knobs, and never asks the WASM OSC stage', () => {
        const wam = makeDistortion({}, 'wam');
        const rust = makeDistortion({}, 'rust');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'rust', distortionDrive: 0.7, distortionMix: 0.5 }), 'C4', 1.5);

        expect(rust.stage.acquire).toHaveBeenCalledTimes(1);
        expect(wam.stage.acquire).not.toHaveBeenCalled();
        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain());
        expect(g.distBus().connect).toHaveBeenCalledWith(rust.node);
        expect(rust.node.connect).toHaveBeenCalledWith(g.envGain());
        expect(rust.made[0].set).toHaveBeenCalledWith(1.5, { drive: 0.7, mix: 0.5 });
    });

    it('is selectable after any host and any filter source', () => {
        for (const waveform of ['wam-saw', 'rust-saw', 'sawtooth'] as const) {
            for (const filterSource of ['native', 'wam', 'dwgs'] as const) {
                if (filterSource === 'wam') makeWamFilter();
                if (filterSource === 'dwgs') makeStageFilter('dwgs');
                const rust = makeDistortion({}, 'rust');
                const { g, v } = voice();
                v.startNote(note({ waveform, filterSource, distortionSource: 'rust' }), 'C4', 0);
                expect(rust.node.connect, `${waveform} / ${filterSource}`).toHaveBeenCalledWith(g.envGain());
            }
        }
    });

    it('keeps its own node across notes that keep it', () => {
        const rust = makeDistortion({}, 'rust');
        const { v } = voice();
        v.startNote(note({ distortionSource: 'rust' }), 'C4', 0);
        v.startNote(note({ distortionSource: 'rust', distortionDrive: 0.9 }), 'D4', 1);
        expect(rust.stage.acquire).toHaveBeenCalledTimes(1);
        expect(rust.made[0].release).not.toHaveBeenCalled();
        expect(rust.made[0].set).toHaveBeenLastCalledWith(1, { drive: 0.9, mix: 1 });
    });

    it('a part that switches source gives the old stage its node back and takes one from the new', () => {
        const wam = makeDistortion({}, 'wam');
        const rust = makeDistortion({}, 'rust');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        v.startNote(note({ distortionSource: 'rust' }), 'D4', 1);

        expect(wam.made[0].release).toHaveBeenCalledTimes(1);
        expect(rust.stage.acquire).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(rust.node);
        expect(rust.node.connect).toHaveBeenCalledWith(g.envGain());
        expect(rust.made[0].set).toHaveBeenLastCalledWith(1, expect.objectContaining({ drive: DEFAULT_DISTORTION_DRIVE }));

        v.startNote(note({ distortionSource: 'wam' }), 'E4', 2);
        expect(rust.made[0].release).toHaveBeenCalledTimes(1);
        expect(wam.stage.acquire).toHaveBeenCalledTimes(2);
    });

    it('reports under its own issue id and label, leaving the WASM OSC report alone', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        makeDistortion({}, 'wam');
        makeDistortion({ unavailable: 'rust_osc.wasm fetch HTTP 404' }, 'rust');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'rust' }), 'C4', 0);

        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain()); // the JS distortion plays instead
        expect(g.mocks.createWaveShaper).toHaveBeenCalledTimes(1);
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('rust'));
        expect(issue).toMatchObject({ status: 'active', activeBackend: 'native', requestedBackend: 'Rust', subsystem: 'distortion' });
        expect(issue!.reason).toContain('rust_osc.wasm fetch HTTP 404');
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))).toBeUndefined();
    });

    it('says so when the engine was never initialised', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        setRustDistortion(null);
        const { v } = voice();
        v.startNote(note({ distortionSource: 'rust' }), 'C4', 0);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('rust'))?.reason).toContain('audio engine not initialized');
    });
});

describe('distortionSource: dwgs', () => {
    it('routes bus → DWGS distortion → envelope gain with the same knobs, and never asks another stage', () => {
        const wam = makeDistortion({}, 'wam');
        const rust = makeDistortion({}, 'rust');
        const dwgs = makeDistortion({}, 'dwgs');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'dwgs', distortionDrive: 0.6, distortionMix: 0.8 }), 'C4', 2);

        expect(dwgs.stage.acquire).toHaveBeenCalledTimes(1);
        expect(wam.stage.acquire).not.toHaveBeenCalled();
        expect(rust.stage.acquire).not.toHaveBeenCalled();
        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain());
        expect(g.distBus().connect).toHaveBeenCalledWith(dwgs.node);
        expect(dwgs.node.connect).toHaveBeenCalledWith(g.envGain());
        expect(dwgs.made[0].set).toHaveBeenCalledWith(2, { drive: 0.6, mix: 0.8 });
    });

    it('is selectable after any host and any filter source', () => {
        for (const waveform of ['wam-saw', 'rust-saw', 'dwgs-saw', 'sawtooth'] as const) {
            for (const filterSource of ['native', 'wam', 'dwgs'] as const) {
                if (filterSource === 'wam') makeWamFilter();
                if (filterSource === 'dwgs') makeStageFilter('dwgs');
                const dwgs = makeDistortion({}, 'dwgs');
                const { g, v } = voice();
                v.startNote(note({ waveform, filterSource, distortionSource: 'dwgs' }), 'C4', 0);
                expect(dwgs.node.connect, `${waveform} / ${filterSource}`).toHaveBeenCalledWith(g.envGain());
            }
        }
    });

    it('a part that switches to or from DWGS swaps nodes between the stages', () => {
        const rust = makeDistortion({}, 'rust');
        const dwgs = makeDistortion({}, 'dwgs');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'rust' }), 'C4', 0);
        v.startNote(note({ distortionSource: 'dwgs' }), 'D4', 1);
        expect(rust.made[0].release).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(dwgs.node);
        v.startNote(note({ distortionSource: 'none' }), 'E4', 2);
        expect(dwgs.made[0].release).toHaveBeenCalledTimes(1);
    });

    it('reports under its own issue id and label', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        makeDistortion({ unavailable: 'dwgs_osc.wasm fetch HTTP 404' }, 'dwgs');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'dwgs' }), 'C4', 0);

        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain()); // the JS distortion plays instead
        expect(g.mocks.createWaveShaper).toHaveBeenCalledTimes(1);
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('dwgs'));
        expect(issue).toMatchObject({ status: 'active', activeBackend: 'native', requestedBackend: 'DWGS', subsystem: 'distortion' });
        expect(issue!.reason).toContain('dwgs_osc.wasm fetch HTTP 404');
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('rust'))).toBeUndefined();
    });
});

describe('distortionSource: cpp', () => {
    it('routes bus → C++ distortion → envelope gain with the same knobs, and never asks another stage', () => {
        const wam = makeDistortion({}, 'wam');
        const rust = makeDistortion({}, 'rust');
        const dwgs = makeDistortion({}, 'dwgs');
        const cpp = makeDistortion({}, 'cpp');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'cpp', distortionDrive: 0.6, distortionMix: 0.8 }), 'C4', 2);

        expect(cpp.stage.acquire).toHaveBeenCalledTimes(1);
        for (const other of [wam, rust, dwgs]) expect(other.stage.acquire).not.toHaveBeenCalled();
        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain());
        expect(g.distBus().connect).toHaveBeenCalledWith(cpp.node);
        expect(cpp.node.connect).toHaveBeenCalledWith(g.envGain());
        expect(cpp.made[0].set).toHaveBeenCalledWith(2, { drive: 0.6, mix: 0.8 });
    });

    it('is selectable after any host and any filter source, the cpp-* host and the C++ filter included', () => {
        for (const waveform of ['wam-saw', 'rust-saw', 'cpp-saw', 'dwgs-saw', 'sawtooth'] as const) {
            for (const filterSource of ['native', 'wam', 'cpp'] as const) {
                if (filterSource === 'wam') makeWamFilter();
                if (filterSource === 'cpp') makeStageFilter('cpp');
                const cpp = makeDistortion({}, 'cpp');
                const { g, v } = voice();
                v.startNote(note({ waveform, filterSource, distortionSource: 'cpp' }), 'C4', 0);
                expect(cpp.node.connect, `${waveform} / ${filterSource}`).toHaveBeenCalledWith(g.envGain());
            }
        }
    });

    it('a part that switches to or from C++ swaps nodes between the stages', () => {
        const rust = makeDistortion({}, 'rust');
        const cpp = makeDistortion({}, 'cpp');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'rust' }), 'C4', 0);
        v.startNote(note({ distortionSource: 'cpp' }), 'D4', 1);
        expect(rust.made[0].release).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(cpp.node);
        v.startNote(note({ distortionSource: 'none' }), 'E4', 2);
        expect(cpp.made[0].release).toHaveBeenCalledTimes(1);
    });

    it('reports under its own issue id and label', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        makeDistortion({ unavailable: 'cpp_osc.wasm fetch HTTP 404' }, 'cpp');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'cpp' }), 'C4', 0);

        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain()); // the JS distortion plays instead
        expect(g.mocks.createWaveShaper).toHaveBeenCalledTimes(1);
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('cpp'));
        expect(issue).toMatchObject({ status: 'active', activeBackend: 'native', requestedBackend: 'C++', subsystem: 'distortion' });
        expect(issue!.reason).toContain('cpp_osc.wasm fetch HTTP 404');
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('rust'))).toBeUndefined();
    });
});

describe('distortionSource: webgpu', () => {
    it('routes bus → GPU table distortion → envelope gain with the same knobs, and never asks a wasm stage', () => {
        const wam = makeDistortion({}, 'wam');
        const rust = makeDistortion({}, 'rust');
        const dwgs = makeDistortion({}, 'dwgs');
        const gpu = makeDistortion({}, 'webgpu');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'webgpu', distortionDrive: 0.35, distortionMix: 0.75 }), 'C4', 3);

        expect(gpu.stage.acquire).toHaveBeenCalledTimes(1);
        for (const other of [wam, rust, dwgs]) expect(other.stage.acquire).not.toHaveBeenCalled();
        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain());
        expect(g.distBus().connect).toHaveBeenCalledWith(gpu.node);
        expect(gpu.node.connect).toHaveBeenCalledWith(g.envGain());
        expect(gpu.made[0].set).toHaveBeenCalledWith(3, { drive: 0.35, mix: 0.75 });
    });

    it('is selectable after any host and any filter source, the WebGPU filter included', () => {
        for (const waveform of ['wam-saw', 'rust-saw', 'wgsl-saw', 'sawtooth'] as const) {
            for (const filterSource of ['native', 'wam', 'webgpu'] as const) {
                if (filterSource === 'wam') makeWamFilter();
                const gpu = makeDistortion({}, 'webgpu');
                const { g, v } = voice();
                v.startNote(note({ waveform, filterSource, distortionSource: 'webgpu' }), 'C4', 0);
                expect(gpu.node.connect, `${waveform} / ${filterSource}`).toHaveBeenCalledWith(g.envGain());
            }
        }
    });

    it('a part that switches to or from the table source swaps nodes with the wasm stages', () => {
        const dwgs = makeDistortion({}, 'dwgs');
        const gpu = makeDistortion({}, 'webgpu');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'dwgs' }), 'C4', 0);
        v.startNote(note({ distortionSource: 'webgpu' }), 'D4', 1);
        expect(dwgs.made[0].release).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(gpu.node);
        v.startNote(note({ distortionSource: 'none' }), 'E4', 2);
        expect(gpu.made[0].release).toHaveBeenCalledTimes(1);
    });

    it('reports under its own issue id and label, as a GPU degradation, while the bake is not there', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        makeDistortion({ unavailable: 'the GPU distortion table is still baking' }, 'webgpu');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'webgpu' }), 'C4', 0);

        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain()); // the JS distortion plays instead
        expect(g.mocks.createWaveShaper).toHaveBeenCalledTimes(1);
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('webgpu'));
        expect(issue).toMatchObject({ status: 'active', activeBackend: 'native', requestedBackend: 'WebGPU', subsystem: 'distortion', category: 'gpu' });
        expect(issue!.reason).toContain('still baking');
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('dwgs'))).toBeUndefined();
    });

    it('says so when the engine was never initialised', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { v } = voice();
        v.startNote(note({ distortionSource: 'webgpu' }), 'C4', 0);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('webgpu'))?.reason).toContain('audio engine not initialized');
    });
});

describe('distortionSource: pyodide', () => {
    it('routes bus → Python table distortion → envelope gain with the same knobs, and asks neither a wasm stage nor the GPU table', () => {
        const wam = makeDistortion({}, 'wam');
        const gpu = makeDistortion({}, 'webgpu');
        const py = makeDistortion({}, 'pyodide');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'pyodide', distortionDrive: 0.6, distortionMix: 0.5 }), 'C4', 2);

        expect(py.stage.acquire).toHaveBeenCalledTimes(1);
        for (const other of [wam, gpu]) expect(other.stage.acquire).not.toHaveBeenCalled();
        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain());
        expect(g.distBus().connect).toHaveBeenCalledWith(py.node);
        expect(py.node.connect).toHaveBeenCalledWith(g.envGain());
        expect(py.made[0].set).toHaveBeenCalledWith(2, { drive: 0.6, mix: 0.5 });
    });

    it('is selectable after any host and any filter source, the Pyodide and WebGPU filters included', () => {
        for (const waveform of ['wam-saw', 'rust-saw', 'wgsl-saw', 'pyodide-saw', 'sawtooth'] as const) {
            for (const filterSource of ['native', 'wam', 'webgpu', 'pyodide'] as const) {
                if (filterSource === 'wam') makeWamFilter();
                const py = makeDistortion({}, 'pyodide');
                const { g, v } = voice();
                v.startNote(note({ waveform, filterSource, distortionSource: 'pyodide' }), 'C4', 0);
                expect(py.node.connect, `${waveform} / ${filterSource}`).toHaveBeenCalledWith(g.envGain());
            }
        }
    });

    it('a part that switches between the two table sources swaps nodes', () => {
        const gpu = makeDistortion({}, 'webgpu');
        const py = makeDistortion({}, 'pyodide');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'webgpu' }), 'C4', 0);
        v.startNote(note({ distortionSource: 'pyodide' }), 'D4', 1);
        expect(gpu.made[0].release).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(py.node);
        v.startNote(note({ distortionSource: 'none' }), 'E4', 2);
        expect(py.made[0].release).toHaveBeenCalledTimes(1);
    });

    it('reports under its own issue id and label, filed under wasm, while the runtime loads — and clears it when it plays', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const py = makeDistortion({ unavailable: 'the Python runtime is still loading' }, 'pyodide');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'pyodide' }), 'C4', 0);

        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain()); // the JS distortion plays instead
        expect(g.mocks.createWaveShaper).toHaveBeenCalledTimes(1);
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('pyodide'));
        expect(issue).toMatchObject({ status: 'active', activeBackend: 'native', requestedBackend: 'Pyodide', subsystem: 'distortion', category: 'wasm' });
        expect(issue!.reason).toContain('the Python runtime is still loading');
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('webgpu'))).toBeUndefined();

        py.stage.unavailableReason.mockReturnValue(null); // the runtime came up
        v.startNote(note({ distortionSource: 'pyodide' }), 'D4', 1);
        expect(py.stage.acquire).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenCalledWith(py.node);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('pyodide'))?.status).not.toBe('active');
    });

    it('says so when the engine was never initialised', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { v } = voice();
        v.startNote(note({ distortionSource: 'pyodide' }), 'C4', 0);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('pyodide'))?.reason).toContain('audio engine not initialized');
    });
});

describe('when the distortion cannot run: said out loud, never silent', () => {
    it('plays the JS distortion instead and reports why, once per cause', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        makeDistortion({ unavailable: 'wamFilter.wasm fetch HTTP 404' });
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        v.startNote(note({ distortionSource: 'wam' }), 'D4', 1);

        // A working path to the envelope gain, through the JS distortion: one node, kept for the second note.
        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain());
        expect(g.mocks.createWaveShaper).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls.filter((c) => String(c[0]).includes('[DistortionSourceFallback]'))).toHaveLength(1);
        expect(String(warn.mock.calls.find((c) => String(c[0]).includes('[DistortionSourceFallback]'))![0])).toContain('wamFilter.wasm fetch HTTP 404');
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('wam'));
        expect(issue).toMatchObject({ status: 'active', activeBackend: 'native', requestedBackend: 'WASM OSC', subsystem: 'distortion' });
        expect(issue!.reason).toContain('HTTP 404');
    });

    it('says so when the engine was never initialised', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        setWamDistortion(null);
        const { v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('wam'));
        expect(issue?.reason).toContain('audio engine not initialized');
    });

    it('says so when a node cannot be created, with the stage\'s own reason', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        makeDistortion({ acquireFails: true });
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        expect(g.mocks.createWaveShaper).toHaveBeenCalledTimes(1); // the JS distortion stands in
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('wam'));
        expect(issue?.reason).toContain('AudioWorkletNode creation failed: boom');
        expect(issue?.activeBackend).toBe('native');
    });

    it('resolves the degradation once the distortion works again', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        // A reason of its own: the once-per-cause set is static on Voice.
        const d = makeDistortion({ unavailable: 'recovery-test: worklet still loading' });
        const { v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))?.status).toBe('active');

        d.stage.unavailableReason.mockReturnValue(null);
        v.startNote(note({ distortionSource: 'wam' }), 'D4', 1);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))?.status).not.toBe('active');
    });

    it('a previously distorted voice that loses the stage hands its node back and takes the JS distortion', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const d = makeDistortion();
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        expect(g.mocks.createWaveShaper).not.toHaveBeenCalled();
        d.stage.unavailableReason.mockReturnValue('worklet died (test)');
        v.startNote(note({ distortionSource: 'wam' }), 'D4', 1);
        expect(d.made[0].release).toHaveBeenCalledTimes(1);
        expect(g.mocks.createWaveShaper).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(g.find(JS_INPUT)); // the JS node's input
    });
});

// The JS node is the shared table node: input → shaper → wet → output, and input → dry → output. Its
// four gains are created when the first note finds the distortion, after the voice's own (gain0-gain5)
// and the note's two.
const JS_INPUT = 'gain6';
const JS_OUTPUT = 'gain7';
const JS_DRY = 'gain8';
const JS_WET = 'gain9';

describe('distortionSource: native (the JS distortion)', () => {
    it('routes bus → WaveShaperNode on the tanh curve for the drive → envelope gain, with the mix as dry / wet gains', () => {
        const { g, v } = voice(); // no stage was built: it needs no engine
        v.startNote(note({ distortionSource: 'native', distortionDrive: 0.5, distortionMix: 0.25 }), 'C4', 1.5);

        expect(g.mocks.createWaveShaper).toHaveBeenCalledTimes(1);
        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain());
        expect(g.distBus().connect).toHaveBeenCalledWith(g.find(JS_INPUT));
        expect(g.find(JS_OUTPUT).connect).toHaveBeenCalledWith(g.envGain());
        const shaper = g.find('shaper') as unknown as { curve: Float32Array; oversample: string };
        expect(shaper.oversample).toBe('none');
        expect(Array.from(shaper.curve)).toEqual(Array.from(nativeDistortionCurve(0.5)));
        const gain = (name: string) => (g.find(name) as unknown as { gain: { setValueAtTime: ReturnType<typeof vi.fn> } }).gain.setValueAtTime;
        expect(gain(JS_DRY)).toHaveBeenCalledWith(0.75, 1.5);
        expect(gain(JS_WET)).toHaveBeenCalledWith(0.25, 1.5);
    });

    it('is always available: nothing is reported, and no other stage is asked', () => {
        const wam = makeDistortion({}, 'wam');
        const py = makeDistortion({}, 'pyodide');
        const { v } = voice();
        v.startNote(note({ distortionSource: 'native' }), 'C4', 0);
        expect(wam.stage.acquire).not.toHaveBeenCalled();
        expect(py.stage.acquire).not.toHaveBeenCalled();
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('native'))).toBeUndefined();
    });

    it('is selectable after any host and any filter source', () => {
        makeWamFilter();
        for (const waveform of ['wam-saw', 'rust-saw', 'wgsl-saw', 'pyodide-saw', 'sawtooth'] as const) {
            for (const filterSource of ['native', 'wam'] as const) {
                const { g, v } = voice();
                v.startNote(note({ waveform, filterSource, distortionSource: 'native' }), 'C4', 0);
                expect(g.find(JS_OUTPUT).connect, `${waveform} / ${filterSource}`).toHaveBeenCalledWith(g.envGain());
            }
        }
    });

    it('keeps one node across notes, follows the drive, and gives it back when switched off', () => {
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'native', distortionDrive: 0.2 }), 'C4', 0);
        const shaper = g.find('shaper') as unknown as { curve: Float32Array };
        const first = shaper.curve;
        v.startNote(note({ distortionSource: 'native', distortionDrive: 0.9 }), 'D4', 1);
        expect(g.mocks.createWaveShaper).toHaveBeenCalledTimes(1);
        expect(shaper.curve).not.toBe(first);
        expect(Array.from(shaper.curve)).toEqual(Array.from(nativeDistortionCurve(0.9)));

        v.startNote(note({ distortionSource: 'none' }), 'E4', 2);
        expect(g.find(JS_OUTPUT).disconnect).toHaveBeenCalled();
        expect(g.distBus().connect).toHaveBeenLastCalledWith(g.envGain());
    });
});

describe('the JS distortion is the terminal fallback', () => {
    const sources = ['wam', 'rust', 'dwgs', 'webgpu', 'pyodide'] as const;

    for (const source of sources) {
        it(`${source}: unavailable → the JS distortion plays, reported once under ${source}'s id; the stage is not used`, () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const d = makeDistortion({ unavailable: `terminal-fallback-test: ${source} down` }, source);
            const { g, v } = voice();
            v.startNote(note({ distortionSource: source }), 'C4', 0);
            v.startNote(note({ distortionSource: source }), 'D4', 1);

            expect(d.stage.acquire).not.toHaveBeenCalled();
            expect(g.mocks.createWaveShaper).toHaveBeenCalledTimes(1);
            expect(g.find(JS_OUTPUT).connect).toHaveBeenCalledWith(g.envGain());
            expect(warn.mock.calls.filter((c) => String(c[0]).includes('[DistortionSourceFallback]'))).toHaveLength(1);
            expect(String(warn.mock.calls.find((c) => String(c[0]).includes('[DistortionSourceFallback]'))![0])).toContain('using the JS distortion');
            const issue = engineDegradationStore.getIssue(distortionSourceIssueId(source));
            expect(issue).toMatchObject({ status: 'active', activeBackend: 'native', subsystem: 'distortion' });
            expect(issue!.message).toContain('using the JS distortion');
            expect(engineDegradationStore.getIssue(distortionSourceIssueId('native'))).toBeUndefined();
        });
    }

    it('hands the JS node back and takes the real source when it comes up, and says it recovered', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const d = makeDistortion({ unavailable: 'terminal-fallback-test: still loading' }, 'pyodide');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'pyodide' }), 'C4', 0);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('pyodide'))?.status).toBe('active');

        d.stage.unavailableReason.mockReturnValue(null);
        v.startNote(note({ distortionSource: 'pyodide' }), 'D4', 1);
        expect(g.find(JS_OUTPUT).disconnect).toHaveBeenCalled(); // the JS node is back in its pool
        expect(d.stage.acquire).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(d.node);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('pyodide'))?.status).not.toBe('active');
    });

    it('is undistorted only when even the JS distortion cannot run (no WaveShaperNode), and says that', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        makeDistortion({ unavailable: 'terminal-fallback-test: wam down too' });
        const { g, v } = voice();
        (g.ctx as unknown as Record<string, unknown>).createWaveShaper = undefined;
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);

        expect(g.distBus().disconnect).not.toHaveBeenCalled(); // the direct wire
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))).toMatchObject({ status: 'active', activeBackend: 'native' });
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('native'))).toMatchObject({
            status: 'active',
            activeBackend: 'none',
            requestedBackend: 'JS',
        });
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('native'))!.reason).toContain('WaveShaperNode is unavailable');
    });
});
