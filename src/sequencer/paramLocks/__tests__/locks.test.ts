/** Parameter locks as data: edits, glides, and how they travel when a pattern is laid on a timeline. */
import { describe, expect, it } from 'vitest';
import type { Note, PartSequence } from '@/types';
import {
    DEFAULT_BASS2_PARAMS, DEFAULT_CLOSED_HAT_PARAMS, DEFAULT_KICK_PARAMS, DEFAULT_OPEN_HAT_PARAMS,
    DEFAULT_SAMPLER_BANK_PARAMS, DEFAULT_SNARE_PARAMS, DEFAULT_SYNTH_PARAMS_A, DEFAULT_SYNTH_PARAMS_B,
} from '@/constants';
import type { KnobConfig } from '@/components/HardwareModule';
import {
    getBass2Controls, getClosedHatControls, getKickControls, getOpenHatControls, getSamplerControls, getSnareControls, getSynthControls,
} from '@/utils/knobConfigs';
import { resolveArrangementTimeline } from '@/utils/songTimeline';
import { tilePartSequence } from '@/utils/songMeter';
import type { InstrumentKey } from '@/stores/instrumentStore';
import { isLockable, lockParam, lockableParams, lockedPatch } from '../knobScale';
import { clearLocks, listLocks, lockMarks, locksAt, setLockSmooth, setLocks } from '../locks';

const seq = (length = 16, notes: number[] = []): PartSequence => ({
    steps: Array.from({ length }, (_, i): Note | null => (notes.includes(i) ? { note: 'C2', velocity: 0.8 } : null)),
});

describe('lock edits', () => {
    it('stores a lock as { step, target, parameter, value } of its part, clamped to 0–1', () => {
        const next = setLocks('partA', seq(), 'filterCutoff', [[0, 0.25], [4, 1.7]]);
        expect(listLocks('partA', next)).toEqual([
            { step: 0, target: 'synthA', parameter: 'filterCutoff', value: 0.25 },
            { step: 4, target: 'synthA', parameter: 'filterCutoff', value: 1 },
        ]);
    });

    it('keeps one lane per knob, whatever the parameter is called', () => {
        const next = setLocks('bass2', setLocks('bass2', seq(), 'cutoff', [[1, 0.1]]), 'filterCutoff', [[1, 0.9]]);
        expect(Object.keys(next.locks!)).toEqual(['cutoff']);
        expect(locksAt(next, 1)).toEqual({ cutoff: 0.9 });
    });

    it('returns the sequence itself when nothing changes, and refuses what a step cannot lock', () => {
        const locked = setLocks('kick', seq(), 'pitch', [[2, 0.5]]);
        expect(setLocks('kick', locked, 'pitch', [[2, 0.5]])).toBe(locked);
        expect(setLocks('bass2', locked, 'waveform', [[2, 1]])).toBe(locked);
        expect(setLocks('kick', locked, 'pitch', [[-1, 0.5], [1.5, 0.5], [3, NaN]])).toBe(locked);
        expect(clearLocks(locked, { low: 5 })).toBe(locked);
    });

    it('clears by step, by parameter, and altogether, leaving no empty containers', () => {
        const locked = setLocks('partA', setLocks('partA', seq(), 'filterCutoff', [[0, 0.2], [4, 0.4]]), 'decay', [[4, 0.6]]);
        expect(locksAt(clearLocks(locked, { low: 4, high: 4 }), 4)).toBeNull();
        expect(Object.keys(clearLocks(locked, { parameter: 'filterCutoff' }).locks!)).toEqual(['decay']);
        expect(clearLocks(locked)).toEqual(seq());
        expect('locks' in clearLocks(locked)).toBe(false);
    });

    it('marks the steps of a note that hold locks', () => {
        const locked = setLocks('partA', seq(), 'filterCutoff', [[4, 0.4], [6, 0.4]]);
        expect(lockMarks(locked.locks, 4, 3)).toBe('0,2');
        expect(lockMarks(locked.locks, 5)).toBe('');
        expect(lockMarks(undefined, 4)).toBe('');
    });
});

describe('smooth locks', () => {
    const smooth = setLockSmooth(setLocks('partA', seq(), 'filterCutoff', [[2, 0.2], [6, 0.6]]), 'filterCutoff', true);

    it('glides between two locks and holds nothing outside them', () => {
        expect([1, 2, 4, 6, 7].map((s) => locksAt(smooth, s)?.filterCutoff ?? null)).toEqual([null, 0.2, expect.closeTo(0.4, 10), 0.6, null]);
    });

    it('does not glide towards a lock past the loop', () => {
        expect(locksAt(smooth, 4, 6)).toBeNull();
    });

    it('is written out when the part is tiled, so a loop point never bends it', () => {
        const tiled = tilePartSequence(smooth, 32, 16);
        expect(tiled.locks!.filterCutoff.smooth).toBeUndefined();
        expect(tiled.locks!.filterCutoff.values.slice(16)).toEqual(tiled.locks!.filterCutoff.values.slice(0, 16));
        expect(locksAt(tiled, 20)!.filterCutoff).toBeCloseTo(0.4, 10);
        expect(locksAt(tiled, 14)).toBeNull();
    });
});

describe('locks on the song timeline', () => {
    it('follow the slot the clip plays, on the clip\'s steps only', () => {
        const locked = setLocks('partA', seq(16, [0]), 'filterCutoff', [[0, 0.3], [5, 0.7]]);
        const { sequences } = resolveArrangementTimeline(
            {
                lengthSteps: 48,
                clips: [
                    { id: 'a', track: 'partA', patternSlot: 0, startStep: 0, lengthSteps: 16, loop: false },
                    { id: 'b', track: 'partA', patternSlot: 1, startStep: 16, lengthSteps: 16, loop: false },
                    { id: 'c', track: 'partA', patternSlot: 1, startStep: 32, lengthSteps: 4, loop: false },
                ],
            } as Parameters<typeof resolveArrangementTimeline>[0],
            { partA: [seq(16, [0]), locked], partB: [], bass2: [], kick: [], snare: [], closedHat: [], openHat: [], sampler: [] },
            { stepCount: 16 },
        );
        const locks = listLocks('partA', sequences.partA).map(({ step, value }) => [step, value]);
        expect(locks).toEqual([[16, 0.3], [21, 0.7], [32, 0.3]]);
    });
});

describe('knob scales', () => {
    const PANELS: Array<[InstrumentKey, object, KnobConfig[]]> = [
        ['synthA', DEFAULT_SYNTH_PARAMS_A, getSynthControls({ ...DEFAULT_SYNTH_PARAMS_A, waveform: 'sawtooth' })],
        ['synthA', DEFAULT_SYNTH_PARAMS_A, getSynthControls({ ...DEFAULT_SYNTH_PARAMS_A, waveform: 'macro-va' } as typeof DEFAULT_SYNTH_PARAMS_A)],
        ['synthB', DEFAULT_SYNTH_PARAMS_B, getSynthControls({ ...DEFAULT_SYNTH_PARAMS_B, waveform: 'sawtooth' })],
        ['bass2', DEFAULT_BASS2_PARAMS, getBass2Controls(DEFAULT_BASS2_PARAMS)],
        ['kick', DEFAULT_KICK_PARAMS, getKickControls(DEFAULT_KICK_PARAMS)],
        ['snare', DEFAULT_SNARE_PARAMS, getSnareControls(DEFAULT_SNARE_PARAMS)],
        ['closedHat', DEFAULT_CLOSED_HAT_PARAMS, getClosedHatControls(DEFAULT_CLOSED_HAT_PARAMS)],
        ['openHat', DEFAULT_OPEN_HAT_PARAMS, getOpenHatControls(DEFAULT_OPEN_HAT_PARAMS)],
        ['sampler', DEFAULT_SAMPLER_BANK_PARAMS, getSamplerControls(DEFAULT_SAMPLER_BANK_PARAMS)],
    ];

    it.each(PANELS.map(([instrument, , controls]) => [instrument, controls] as const))('%s: every knob on the panel can be locked', (instrument, controls) => {
        const refused = controls.map((c) => c.id).filter((id) => !isLockable(instrument, id));
        expect(refused).toEqual(instrument === 'bass2' ? ['waveform'] : []);
        expect(controls.every((c) => refused.includes(c.id) || lockableParams(instrument).includes(lockParam(instrument, c.id)))).toBe(true);
    });

    it.each(PANELS)('%s: locking a knob where it stands leaves the patch as it is', (instrument, patch, controls) => {
        for (const control of controls) {
            if (!isLockable(instrument, control.id) || control.id.startsWith('macro')) continue;
            const before = (patch as Record<string, number | undefined>)[control.id];
            if (before === undefined) continue;
            const after = lockedPatch(instrument, patch, { [control.id]: control.value }) as Record<string, number>;
            expect(after[control.id], control.id).toBeCloseTo(before, 6);
        }
    });

    it('sets macro knobs inside the macro patch', () => {
        const patch = { ...DEFAULT_SYNTH_PARAMS_A, macro: { harmonics: 0.1, timbre: 0.2 } };
        expect(lockedPatch('synthA', patch, { macroTimbre: 0.9 }).macro).toEqual({ harmonics: 0.1, timbre: 0.9 });
        expect(patch.macro.timbre).toBe(0.2);
    });

    it('takes BASS 2 locks on the SynthParams the generic renderer gives it', () => {
        expect(lockedPatch('synthA', DEFAULT_SYNTH_PARAMS_A, { cutoff: 0.5 }).filterCutoff).toBe(4000);
    });
});

