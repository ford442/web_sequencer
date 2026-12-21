/**
 * Tests for per-voice engine selection (open303 / jc303).
 *
 * Covers:
 *  - Open303Oscillator.setEngine303() posts the correct worklet message
 *  - Open303Manager.setBass1Engine() / setBass2Engine() delegate to oscillators
 *  - Default values: Bass2Params.engine303 = 'open303', SynthParams.engine303 = undefined
 *  - Engine303 type values are 'open303' and 'jc303'
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Open303Oscillator } from '../engines/Open303Oscillator';
import { Open303Manager } from '../engines/Open303Manager';
import { DEFAULT_BASS2_PARAMS } from '../constants';
import type { Engine303, Bass2Params, SynthParams } from '../types';
import { OPEN303_PARAM_IDS } from '../audio-worklets/open303/shared';
import { EventType } from '../shared/rt/eventLayout';
import { postedRecords } from '../test/helpers/controlPlaneRecords';
import type { VoiceEventRoute } from '../audio/controlPlane/VoiceEventRoute';

// Private members the tests inject fakes into.
interface Open303OscillatorInternals {
    workletNode: AudioWorkletNode | null;
    isReady: boolean;
    events: VoiceEventRoute;
}
interface Open303ManagerInternals {
    bass1: Open303Oscillator | null;
    bass2: Open303Oscillator | null;
    lead303: Open303Oscillator | null;
    lead303Ready: boolean;
}
const oscInternals = (o: Open303Oscillator) => o as unknown as Open303OscillatorInternals;
const mgrInternals = (m: Open303Manager) => m as unknown as Open303ManagerInternals;

// ---------------------------------------------------------------------------
// Open303Oscillator.setEngine303
// ---------------------------------------------------------------------------

describe('Open303Oscillator.setEngine303()', () => {
    let oscillator: Open303Oscillator;
    let mockPostMessage: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        oscillator = new Open303Oscillator();
        mockPostMessage = vi.fn();

        // Inject a fake worklet node with a mock port
        const fakePort = { postMessage: mockPostMessage } as unknown as MessagePort;
        const fakeNode = { port: fakePort } as unknown as AudioWorkletNode;
        oscInternals(oscillator).workletNode = fakeNode;
        oscInternals(oscillator).isReady = true;
        // The route init opens; params travel on it as records (#1497 P2).
        oscInternals(oscillator).events.open(fakePort, { sampleRate: 48000, sharedMemory: false, voiceRing: false });
    });

    const resentParams = () => postedRecords(mockPostMessage).filter((e) => e.type === EventType.Param).map((e) => e.target);

    it('posts a set-engine message with engine="jc303" and re-pushes params', () => {
        oscillator.setEngine303('jc303');

        expect(mockPostMessage).toHaveBeenCalledWith({
            type: 'set-engine',
            data: { engine: 'jc303' },
        });
        expect(resentParams()).toContain(OPEN303_PARAM_IDS.setCutoff);
    });

    it('posts a set-engine message with engine="open303" and re-pushes params', () => {
        oscillator.setEngine303('open303');

        expect(mockPostMessage).toHaveBeenCalledWith({
            type: 'set-engine',
            data: { engine: 'open303' },
        });
        expect(resentParams().length).toBeGreaterThan(0);
    });

    it('does nothing when workletNode is null (not yet initialised)', () => {
        oscInternals(oscillator).workletNode = null;
        oscillator.setEngine303('jc303');
        expect(mockPostMessage).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// Open303Manager engine delegation
// ---------------------------------------------------------------------------

describe('Open303Manager engine selection', () => {
    let manager: Open303Manager;
    let bass1SetEngine: ReturnType<typeof vi.fn>;
    let bass2SetEngine: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        manager = new Open303Manager();

        bass1SetEngine = vi.fn();
        bass2SetEngine = vi.fn();

        // Inject fake oscillators that track setEngine303 calls
        const fakeBass1 = { setEngine303: bass1SetEngine } as unknown as Open303Oscillator;
        const fakeBass2 = { setEngine303: bass2SetEngine } as unknown as Open303Oscillator;

        mgrInternals(manager).bass1 = fakeBass1;
        mgrInternals(manager).bass2 = fakeBass2;
    });

    it('setBass1Engine delegates to bass1.setEngine303()', () => {
        manager.setBass1Engine('jc303');
        expect(bass1SetEngine).toHaveBeenCalledOnce();
        expect(bass1SetEngine).toHaveBeenCalledWith('jc303');
        expect(bass2SetEngine).not.toHaveBeenCalled();
    });

    it('setBass2Engine delegates to bass2.setEngine303()', () => {
        manager.setBass2Engine('open303');
        expect(bass2SetEngine).toHaveBeenCalledOnce();
        expect(bass2SetEngine).toHaveBeenCalledWith('open303');
        expect(bass1SetEngine).not.toHaveBeenCalled();
    });

    it('setBass1Engine is a no-op when bass1 is null', () => {
        mgrInternals(manager).bass1 = null;
        expect(() => manager.setBass1Engine('jc303')).not.toThrow();
    });

    it('setBass2Engine is a no-op when bass2 is null', () => {
        mgrInternals(manager).bass2 = null;
        expect(() => manager.setBass2Engine('jc303')).not.toThrow();
    });

    it('supports switching back to open303 from jc303', () => {
        manager.setBass2Engine('jc303');
        manager.setBass2Engine('open303');
        expect(bass2SetEngine).toHaveBeenCalledTimes(2);
        expect(bass2SetEngine).toHaveBeenNthCalledWith(1, 'jc303');
        expect(bass2SetEngine).toHaveBeenNthCalledWith(2, 'open303');
    });
});

// ---------------------------------------------------------------------------
// Open303Manager lead303 engine delegation (partA / SYNTH A LEAD)
// ---------------------------------------------------------------------------

describe('Open303Manager lead303 engine selection', () => {
    let manager: Open303Manager;
    let lead303SetEngine: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        manager = new Open303Manager();
        lead303SetEngine = vi.fn();

        const fakeLead303 = { setEngine303: lead303SetEngine } as unknown as Open303Oscillator;
        mgrInternals(manager).lead303 = fakeLead303;
    });

    it('setLead303Engine delegates to lead303.setEngine303()', () => {
        manager.setLead303Engine('jc303');
        expect(lead303SetEngine).toHaveBeenCalledOnce();
        expect(lead303SetEngine).toHaveBeenCalledWith('jc303');
    });

    it('setLead303Engine with "open303" delegates correctly', () => {
        manager.setLead303Engine('open303');
        expect(lead303SetEngine).toHaveBeenCalledOnce();
        expect(lead303SetEngine).toHaveBeenCalledWith('open303');
    });

    it('setLead303Engine is a no-op when lead303 is null', () => {
        mgrInternals(manager).lead303 = null;
        expect(() => manager.setLead303Engine('jc303')).not.toThrow();
    });

    it('supports switching back to open303 from jc303', () => {
        manager.setLead303Engine('jc303');
        manager.setLead303Engine('open303');
        expect(lead303SetEngine).toHaveBeenCalledTimes(2);
        expect(lead303SetEngine).toHaveBeenNthCalledWith(1, 'jc303');
        expect(lead303SetEngine).toHaveBeenNthCalledWith(2, 'open303');
    });

    it('isLead303Ready returns false when lead303Ready is false', () => {
        mgrInternals(manager).lead303Ready = false;
        expect(manager.isLead303Ready()).toBe(false);
    });

    it('isLead303Ready returns true when lead303Ready is true', () => {
        mgrInternals(manager).lead303Ready = true;
        expect(manager.isLead303Ready()).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Default parameter values
// ---------------------------------------------------------------------------

describe('DEFAULT_BASS2_PARAMS.engine303', () => {
    it('defaults to "open303" for backward compatibility', () => {
        expect(DEFAULT_BASS2_PARAMS.engine303).toBe('open303');
    });
});

// ---------------------------------------------------------------------------
// Type-level checks (Engine303 values, optional fields)
// ---------------------------------------------------------------------------

describe('Engine303 type', () => {
    it('accepts "open303" as a valid Engine303 value', () => {
        const e: Engine303 = 'open303';
        expect(e).toBe('open303');
    });

    it('accepts "jc303" as a valid Engine303 value', () => {
        const e: Engine303 = 'jc303';
        expect(e).toBe('jc303');
    });
});

describe('Bass2Params.engine303 (optional field)', () => {
    it('can be undefined (backward compat with saved presets)', () => {
        const params: Bass2Params = {
            waveform: '303-saw',
            cutoff: 3000,
            resonance: 12,
            filterMode: 0,
            decay: 0.4,
            accent: 0.7,
            envMod: 0.5,
            volume: 0.45,
            pitch: -12,
            // engine303 intentionally omitted
        };
        expect(params.engine303).toBeUndefined();
    });

    it('accepts "jc303" explicitly', () => {
        const params: Bass2Params = {
            waveform: '303-sqr',
            cutoff: 2000,
            resonance: 8,
            filterMode: 0,
            decay: 0.3,
            accent: 0.5,
            envMod: 0.4,
            volume: 0.4,
            pitch: 0,
            engine303: 'jc303',
        };
        expect(params.engine303).toBe('jc303');
    });
});

describe('SynthParams.engine303 (optional field)', () => {
    it('can be undefined for non-303 waveforms', () => {
        const params: SynthParams = {
            waveform: 'sawtooth',
            pitch: 0,
            filterCutoff: 2000,
            filterResonance: 1,
            attack: 0.01,
            decay: 0.2,
            sustain: 0.7,
            release: 0.3,
            length: 0.25,
            volume: 0.8,
            delayTime: 0,
            delayFeedback: 0,
            delayMix: 0,
        };
        expect(params.engine303).toBeUndefined();
    });

    it('accepts "jc303" for 303 waveforms', () => {
        const params: SynthParams = {
            waveform: '303-saw',
            pitch: 0,
            filterCutoff: 3000,
            filterResonance: 8,
            attack: 0.01,
            decay: 0.3,
            sustain: 0,
            release: 0.1,
            length: 0.25,
            volume: 0.8,
            delayTime: 0,
            delayFeedback: 0,
            delayMix: 0,
            engine303: 'jc303',
        };
        expect(params.engine303).toBe('jc303');
    });
});
