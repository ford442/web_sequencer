import { describe, expect, it } from 'vitest';
import { DRAWN_REST_LENGTH, DRAWN_REST_VELOCITY, drawnRestPitch, dropRests, isRestTrack, restStepAt, toggleDrawnRest } from '../restSteps';
import type { PartSequence } from '../../types';

const rest = { note: 'C3', velocity: 0.8, length: 0.5 };

describe('restSteps', () => {
    it('a rest plays only where its step is empty', () => {
        const seq: PartSequence = { steps: [null, { note: 'C3', velocity: 1 }], rests: [rest, rest] };
        expect(restStepAt(seq, 0)).toBe(rest);
        expect(restStepAt(seq, 1)).toBeNull();
        expect(restStepAt({ steps: [null] }, 0)).toBeNull();
    });

    it('drops the edited range and keeps the rest', () => {
        const seq: PartSequence = { steps: [null, null, null], rests: [rest, rest, rest] };
        const out = dropRests(seq, 1);
        expect(out.rests).toEqual([rest, null, rest]);
        expect(seq.rests).toEqual([rest, rest, rest]); // not mutated (undo keeps the old pattern)
    });

    it('returns the same sequence when nothing changes, and removes an emptied array', () => {
        const none: PartSequence = { steps: [null] };
        expect(dropRests(none, 0)).toBe(none);
        const one: PartSequence = { steps: [null, null], rests: [null, rest] };
        expect(dropRests(one, 0)).toBe(one);
        expect('rests' in dropRests(one, 0, 1)).toBe(false);
    });

    it('a drawn rest takes the nearest note before it, wrapping, else the fallback', () => {
        const steps = [null, { note: 'E2', velocity: 1 }, null, { note: 'G2', velocity: 1 }, null];
        expect(drawnRestPitch(steps, 2, 'C3')).toBe('E2');
        expect(drawnRestPitch(steps, 4, 'C3')).toBe('G2');
        expect(drawnRestPitch(steps, 0, 'C3')).toBe('G2'); // wraps from the end
        expect(drawnRestPitch([null, null], 1, 'C3')).toBe('C3');
    });

    it('toggles a drawn rest on an empty step only, without touching the input', () => {
        const seq: PartSequence = { steps: [{ note: 'A1', velocity: 1 }, null, null, null] };
        const drawn = toggleDrawnRest(seq, 2, 'C3');
        expect(drawn.rests).toEqual([null, null, { note: 'A1', velocity: DRAWN_REST_VELOCITY, length: DRAWN_REST_LENGTH }, null]);
        expect(restStepAt(drawn, 2)).toEqual(drawn.rests![2]);
        expect(seq.rests).toBeUndefined();
        // a second rest keeps the first; taking both off removes the array
        const two = toggleDrawnRest(drawn, 3, 'C3');
        expect(two.rests!.filter(Boolean)).toHaveLength(2);
        expect('rests' in toggleDrawnRest(toggleDrawnRest(two, 2, 'C3'), 3, 'C3')).toBe(false);
        // a note, or a step past the end, is left alone
        expect(toggleDrawnRest(seq, 0, 'C3')).toBe(seq);
        expect(toggleDrawnRest(seq, 4, 'C3')).toBe(seq);
        expect(toggleDrawnRest(seq, -1, 'C3')).toBe(seq);
    });

    it('rests go on the 303 tracks only', () => {
        expect(['partA', 'partB', 'bass2'].every(isRestTrack)).toBe(true);
        expect(['kick', 'sampler', 'closedHat'].some(isRestTrack)).toBe(false);
    });
});
