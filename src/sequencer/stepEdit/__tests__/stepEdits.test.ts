import { describe, expect, it } from 'vitest';
import type { Note, PartSequence, Pattern } from '@/types';
import { UPDATED_INITIAL_PATTERN } from '@/constants/appDefaults';
import { applyStepIntent, trackSequence, updateStep, withTrackSequence, writeStep } from '../stepEdits';

const n = (note: string, extra: Partial<Note> = {}): Note => ({ note, velocity: 1, length: 1, ...extra });
const rest = { note: 'D2', velocity: 0.8, length: 0.5 };
const seq = (steps: (Note | null)[], extra: Partial<PartSequence> = {}): PartSequence => ({ steps, ...extra });

describe('writeStep', () => {
    it('clears the steps a long note covers, up to the end of the pattern', () => {
        const from = seq([null, null, n('E3'), n('F3')]);
        expect(writeStep(from, 1, n('C3', { length: 2 }), 2).steps).toEqual([null, n('C3', { length: 2 }), null, n('F3')]);
        expect(writeStep(from, 2, n('C3', { length: 9 }), 9).steps).toEqual([null, null, n('C3', { length: 9 }), null]);
    });

    it('drops the rests of the steps it claims and keeps the others, without mutating the input', () => {
        const from = seq([null, null, null, null], { rests: [rest, rest, rest, null] });
        const frozen = JSON.stringify(from);
        expect(writeStep(from, 1, n('C3', { length: 2 }), 2).rests).toEqual([rest, null, null, null]);
        expect(JSON.stringify(from)).toBe(frozen);
    });

    it('silence leaves the steps after it alone', () => {
        expect(writeStep(seq([n('C3', { length: 2 }), n('E3')]), 0, null).steps).toEqual([null, n('E3')]);
    });
});

describe('updateStep', () => {
    it('leaves an empty step empty, even past the end of the pattern', () => {
        const from = seq([null, n('E3')]);
        expect(updateStep(from, 0, { length: 2 })).toBe(from);
        expect(updateStep(from, 9, { slide: true })).toBe(from);
    });
});

describe('applyStepIntent', () => {
    it('adds the track default note', () => {
        expect(applyStepIntent(seq([null]), 0, 'add-note', 'partB').steps[0]?.note).toBe('C3');
        expect(applyStepIntent(seq([null]), 0, 'add-note', 'sampler').steps[0]).toEqual({ note: 'C4', velocity: 1, length: 1, slide: false });
    });

    it('toggles slide, and a major triad on and off', () => {
        const slid = applyStepIntent(seq([n('C4')]), 0, 'toggle-slide', 'partA');
        expect(slid.steps[0]?.slide).toBe(true);
        expect(applyStepIntent(slid, 0, 'toggle-slide', 'partA').steps[0]?.slide).toBe(false);

        const chord = applyStepIntent(seq([n('C4')]), 0, 'toggle-chord', 'partA');
        expect(chord.steps[0]?.chord).toEqual(['E4', 'G4']);
        expect(applyStepIntent(chord, 0, 'toggle-chord', 'partA').steps[0]?.chord).toEqual([]);
    });

    it('returns the same sequence when there is nothing to change', () => {
        const odd = seq([n('not a note'), null]);
        expect(applyStepIntent(odd, 0, 'toggle-chord', 'partA')).toBe(odd);
        expect(applyStepIntent(odd, 1, 'toggle-slide', 'partA')).toBe(odd);
        expect(applyStepIntent(odd, 0, 'toggle-rest', 'partA')).toBe(odd);
    });
});

describe('withTrackSequence', () => {
    it('replaces one bank and keeps the identity of everything else', () => {
        const pattern: Pattern = UPDATED_INITIAL_PATTERN;
        const next = withTrackSequence(pattern, 'sampler', 2, seq([n('C4')]));
        expect(trackSequence(next, 'sampler', 2).steps).toEqual([n('C4')]);
        expect(next.sampler[1]).toBe(pattern.sampler[1]);
        expect(next.partA).toBe(pattern.partA);
        expect(pattern.sampler[2]).not.toBe(next.sampler[2]);
    });
});
