/**
 * What the stem export's 303 route adds around the engine so a part renders
 * as the live voice plays it (#1773): the knobs each note re-sends, and the
 * voice strip's drive send.
 */
import { describe, expect, it } from 'vitest';
import type { Note, PartSequence, SynthParams } from '../../types';
import type { Offline303Params, Offline303Step } from '../../audio/offline/OfflineOpen303Engine';
import { applyOpen303StripDrive, waveShaperSample } from '../../audio/offline/open303StripDrive';
import { makeDistortionCurve } from '../../hooks/audioEngine/distortion';
import { OPEN303_STRIP_DRIVE_CURVE } from '../../audio/graph/engineStrips';
import { knobFieldsFor, knobsOnNoteSteps, stripDriveChanges } from '../stemExport303';

const N = (note = 36): Offline303Step => ({ note, velocity: 90 });
const R: Offline303Step = { note: 0, rest: true };
const KNOBS: Partial<Offline303Params> = { cutoff: 0.35, resonance: 0.4, decay: 0.4, volume: 0.9, accent: 0.78, envMod: 0 };

describe('knobsOnNoteSteps', () => {
    const fields = knobFieldsFor('partB');

    it('no lanes: nothing per step', () => {
        expect(knobsOnNoteSteps([N(), N()], undefined, KNOBS, fields)).toBeUndefined();
    });

    it('a lane wins on the steps it covers; the next note step after it ends gets the knob back, a rest holds', () => {
        const steps = [N(), N(), R, N(), N()];
        const lanes = [{ cutoff: 0.9 }, { cutoff: 0.6 }, undefined, undefined, undefined];
        expect(knobsOnNoteSteps(steps, lanes, KNOBS, fields)).toEqual([
            { cutoff: 0.9 },
            { cutoff: 0.6 },
            undefined, // a rest: no note re-applies the knobs, the lane value holds
            { cutoff: 0.35 }, // the knob, as applyBass1Params sends it with the note
            undefined, // already there
        ]);
    });

    it('re-sends only what apply*Params sends: SYNTH A / B leave accent and env mod alone, BASS 2 does not', () => {
        const steps = [N(), N()];
        const lanes = [{ accent: 0.1, envMod: 0.9 }, undefined];
        expect(knobsOnNoteSteps(steps, lanes, KNOBS, knobFieldsFor('partA'))![1]).toBeUndefined();
        expect(knobsOnNoteSteps(steps, lanes, KNOBS, knobFieldsFor('bass2'))![1]).toEqual({ accent: 0.78, envMod: 0 });
    });
});

describe('stripDriveChanges', () => {
    const seq = (notes: Array<Partial<Note> | null>): PartSequence => ({
        steps: notes.map((n) => (n ? { note: 'C2', velocity: 0.9, ...n } : null)),
    });
    const params = (drive?: number) => ({ drive } as unknown as SynthParams);

    it('the DRIVE knob from the first note on; nothing when it is 0', () => {
        expect(stripDriveChanges([N(), N()], seq([{}, {}]), params(0.4), undefined)).toEqual([{ step: 0, amount: 0.4 }]);
        expect(stripDriveChanges([N(), N()], seq([{}, {}]), params(undefined), undefined)).toEqual([]);
    });

    it('a step\'s own drive for that note; a rest keeps what was set', () => {
        const steps = [N(), N(), R, N()];
        expect(stripDriveChanges(steps, seq([{}, { drive: 0.8 }, null, {}]), params(0.2), undefined)).toEqual([
            { step: 0, amount: 0.2 },
            { step: 1, amount: 0.8 },
            { step: 3, amount: 0.2 },
        ]);
    });

    it('a drive lane on every step it covers, rest steps included, over the step\'s own drive', () => {
        const steps = [N(), R, N(), N()];
        expect(stripDriveChanges(steps, seq([{ drive: 0.9 }, null, {}, {}]), params(0), [0.3, 0.5, undefined, undefined])).toEqual([
            { step: 0, amount: 0.3 },
            { step: 1, amount: 0.5 },
            { step: 2, amount: 0 }, // past the lane: the knob again
        ]);
    });
});

describe('the strip drive stage', () => {
    const curve = makeDistortionCurve(OPEN303_STRIP_DRIVE_CURVE);

    it('reads the curve as a WaveShaperNode with oversample none does', () => {
        const n = curve.length;
        expect(waveShaperSample(curve, -1)).toBe(curve[0]);
        expect(waveShaperSample(curve, -2)).toBe(curve[0]);
        expect(waveShaperSample(curve, 1)).toBe(curve[n - 1]);
        expect(waveShaperSample(curve, 3)).toBe(curve[n - 1]);
        // On a curve point exactly, and halfway between two.
        const x = (2 * 100) / (n - 1) - 1;
        expect(waveShaperSample(curve, x)).toBeCloseTo(curve[100], 6);
        const half = (2 * 100.5) / (n - 1) - 1;
        expect(waveShaperSample(curve, half)).toBeCloseTo((curve[100] + curve[101]) / 2, 6);
    });

    it('crossfades dry into the shaper per segment, and leaves amount-0 stretches bit-identical', () => {
        const input = Float32Array.from({ length: 300 }, (_, i) => Math.sin(i / 7) * 0.6);
        const out = input.slice();
        applyOpen303StripDrive(out, [{ frame: 0, amount: 0 }, { frame: 100, amount: 1 }, { frame: 200, amount: 0.25 }]);
        expect(Array.from(out.subarray(0, 100))).toEqual(Array.from(input.subarray(0, 100)));
        for (const i of [100, 150, 199]) expect(out[i]).toBeCloseTo(waveShaperSample(curve, input[i]), 6);
        for (const i of [200, 250, 299]) expect(out[i]).toBeCloseTo(0.75 * input[i] + 0.25 * waveShaperSample(curve, input[i]), 6);
        // makeDistortionCurve(100) is a hard saturator that tops out near 0.35:
        // it lifts a quiet input and squashes a loud one.
        expect(waveShaperSample(curve, 0.2)).toBeGreaterThan(0.3);
        expect(waveShaperSample(curve, 0.9)).toBeLessThan(0.36);
    });

    it('no change at all without a non-zero amount', () => {
        const input = Float32Array.from([0.1, -0.5, 0.9]);
        const out = input.slice();
        applyOpen303StripDrive(out, []);
        applyOpen303StripDrive(out, [{ frame: 0, amount: 0 }]);
        expect(Array.from(out)).toEqual(Array.from(input));
    });
});
