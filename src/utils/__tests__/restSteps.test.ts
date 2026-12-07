import { describe, expect, it } from 'vitest';
import { dropRests, restStepAt } from '../restSteps';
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
});
