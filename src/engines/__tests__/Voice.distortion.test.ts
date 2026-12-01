// The post-filter distortion on Voice (#1663), "WASM OSC" and "C++ OSC":
//
//   - it is chosen apart from the oscillator and from the filter source: every filter's
//     output joins one bus, and that bus feeds the envelope gain directly (no distortion)
//     or through the distortion node (the chosen source's waveshaper);
//   - drive / mix reach the node, clamped;
//   - if it cannot run, the note plays undistorted and says so — once per cause, in
//     the degradation store — and recovers when it works again;
//   - nothing about it disturbs the filter routing.

import { describe, expect, it, vi } from 'vitest';
import { Voice } from '../VoiceManager';
import { distortionSourceIssueId, DEFAULT_DISTORTION_DRIVE, type StagedDistortionSource } from '../backends/distortionSource';
import { setWamDistortion } from '../WamDistortion';
import { setDistortionStage } from '../distortionStages';
import type { DistortionStage, DistortionStageNode } from '../DistortionStage';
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
    setDistortionStage('cpp', null);
    engineDegradationStore.clear(distortionSourceIssueId('wam'));
    engineDegradationStore.clear(distortionSourceIssueId('cpp'));
});

function makeDistortion(opts: { unavailable?: string | null; acquireFails?: boolean; source?: StagedDistortionSource } = {}) {
    const source = opts.source ?? 'wam';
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
            return d as unknown as DistortionStageNode;
        }),
    };
    setDistortionStage(source, stage as unknown as DistortionStage);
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

describe('when the distortion cannot run: said out loud, never silent', () => {
    it('plays undistorted and reports why, once per cause', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        makeDistortion({ unavailable: 'wamFilter.wasm fetch HTTP 404' });
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        v.startNote(note({ distortionSource: 'wam' }), 'D4', 1);

        // Still a working path to the envelope gain.
        expect(g.distBus().disconnect).not.toHaveBeenCalled();
        expect(warn.mock.calls.filter((c) => String(c[0]).includes('[DistortionSourceFallback]'))).toHaveLength(1);
        expect(String(warn.mock.calls.find((c) => String(c[0]).includes('[DistortionSourceFallback]'))![0])).toContain('wamFilter.wasm fetch HTTP 404');
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('wam'));
        expect(issue).toMatchObject({ status: 'active', activeBackend: 'none', requestedBackend: 'WASM OSC', subsystem: 'distortion' });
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
        expect(g.distBus().disconnect).not.toHaveBeenCalled();
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('wam'));
        expect(issue?.reason).toContain('AudioWorkletNode creation failed: boom');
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

    it('a previously distorted voice that loses the stage drops to the direct wire, node returned', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const d = makeDistortion();
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        d.stage.unavailableReason.mockReturnValue('worklet died (test)');
        v.startNote(note({ distortionSource: 'wam' }), 'D4', 1);
        expect(d.made[0].release).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(g.envGain());
    });
});

describe('distortionSource: cpp (the C++ OSC distortion)', () => {
    it('routes bus → its own distortion → envelope gain, never asking the WASM OSC stage', () => {
        const wam = makeDistortion({ source: 'wam' });
        const cpp = makeDistortion({ source: 'cpp' });
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'cpp', distortionDrive: 0.8, distortionMix: 0.6 }), 'C4', 2.5);

        expect(wam.stage.acquire).not.toHaveBeenCalled();
        expect(cpp.stage.acquire).toHaveBeenCalledTimes(1);
        expect(g.distBus().disconnect).toHaveBeenCalledWith(g.envGain());
        expect(g.distBus().connect).toHaveBeenCalledWith(cpp.node);
        expect(cpp.node.connect).toHaveBeenCalledWith(g.envGain());
        expect(cpp.made[0].set).toHaveBeenCalledWith(2.5, { drive: 0.8, mix: 0.6 });
    });

    it('is independent of the oscillator and of the filter source, like the WASM OSC one', () => {
        for (const waveform of ['wam-saw', 'rust-saw', 'cpp-saw', 'sawtooth'] as const) {
            const d = makeDistortion({ source: 'cpp' });
            const { g, v } = voice();
            v.startNote(note({ waveform, distortionSource: 'cpp' }), 'C4', 0);
            expect(d.node.connect, waveform).toHaveBeenCalledWith(g.envGain());
        }
        const d = makeDistortion({ source: 'cpp' });
        makeStageFilter('cpp');
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'cpp', filterSource: 'cpp' }), 'C4', 0);
        expect(g.distBus().connect).toHaveBeenCalledWith(d.node);
    });

    it('a voice that changes source hands the other source\'s node back before taking one of the new', () => {
        const wam = makeDistortion({ source: 'wam' });
        const cpp = makeDistortion({ source: 'cpp' });
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'wam' }), 'C4', 0);
        expect(wam.stage.acquire).toHaveBeenCalledTimes(1);

        v.startNote(note({ distortionSource: 'cpp' }), 'D4', 1);
        expect(wam.made[0].release).toHaveBeenCalledTimes(1);
        expect(cpp.stage.acquire).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(cpp.node);
        expect(cpp.made[0].set).toHaveBeenLastCalledWith(1, { drive: DEFAULT_DISTORTION_DRIVE, mix: 1 });

        // And back, and off: each time exactly one stage holds a node.
        v.startNote(note({ distortionSource: 'wam' }), 'E4', 2);
        expect(cpp.made[0].release).toHaveBeenCalledTimes(1);
        expect(wam.stage.acquire).toHaveBeenCalledTimes(2);
        v.startNote(note({ distortionSource: 'none' }), 'F4', 3);
        expect(wam.made[1].release).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(g.envGain());
    });

    it('keeps its node across notes that keep the source (no churn per note)', () => {
        const d = makeDistortion({ source: 'cpp' });
        const { v } = voice();
        v.startNote(note({ distortionSource: 'cpp' }), 'C4', 0);
        v.startNote(note({ distortionSource: 'cpp', distortionDrive: 0.9 }), 'D4', 1);
        expect(d.stage.acquire).toHaveBeenCalledTimes(1);
        expect(d.made[0].release).not.toHaveBeenCalled();
    });

    it('reports its own fallback under its own id, naming "C++ OSC", while the WASM OSC one keeps working', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const wam = makeDistortion({ source: 'wam' });
        makeDistortion({ source: 'cpp', unavailable: 'cpp_osc.wasm fetch HTTP 404 (cpp-fallback-test)' });
        const { g, v } = voice();

        v.startNote(note({ distortionSource: 'cpp' }), 'C4', 0);
        expect(g.distBus().disconnect).not.toHaveBeenCalled(); // undistorted, with a path to the envelope gain
        const issue = engineDegradationStore.getIssue(distortionSourceIssueId('cpp'));
        expect(issue).toMatchObject({ status: 'active', activeBackend: 'none', requestedBackend: 'C++ OSC', subsystem: 'distortion' });
        expect(issue!.reason).toContain('cpp_osc.wasm fetch HTTP 404');
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('wam'))).toBeUndefined();
        expect(warn.mock.calls.filter((c) => String(c[0]).includes('[DistortionSourceFallback]'))).toHaveLength(1);

        // The WASM OSC distortion is unaffected by the C++ one being down.
        v.startNote(note({ distortionSource: 'wam' }), 'D4', 1);
        expect(wam.stage.acquire).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(wam.node);
    });

    it('resolves its degradation once it works again, and a drop-out returns a held node', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const d = makeDistortion({ source: 'cpp', unavailable: 'cpp-recovery-test: worklet still loading' });
        const { g, v } = voice();
        v.startNote(note({ distortionSource: 'cpp' }), 'C4', 0);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('cpp'))?.status).toBe('active');

        d.stage.unavailableReason.mockReturnValue(null);
        v.startNote(note({ distortionSource: 'cpp' }), 'D4', 1);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('cpp'))?.status).not.toBe('active');

        d.stage.unavailableReason.mockReturnValue('worklet died (cpp-test)');
        v.startNote(note({ distortionSource: 'cpp' }), 'E4', 2);
        expect(d.made[0].release).toHaveBeenCalledTimes(1);
        expect(g.distBus().connect).toHaveBeenLastCalledWith(g.envGain());
    });

    it('says so when the engine was never initialised', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { v } = voice();
        v.startNote(note({ distortionSource: 'cpp' }), 'C4', 0);
        expect(engineDegradationStore.getIssue(distortionSourceIssueId('cpp'))?.reason).toContain('audio engine not initialized');
    });
});
