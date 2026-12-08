import { describe, expect, it } from 'vitest';
import type { Note } from '../../../types';
import { g2pText } from '../../../engines/rubberband/alignment/g2p';
import { hasVocalPhrase, syllablePriors, syllableStepDurations } from '../vocalPriors';

const n = (length?: number): Note => ({ note: 'C4', velocity: 1, ...(length ? { length } : {}) });

function lane(at: Record<number, number | undefined>, size = 32): (Note | null)[] {
    const steps = Array<Note | null>(size).fill(null);
    for (const [i, len] of Object.entries(at)) steps[Number(i)] = n(len);
    return steps;
}

describe('syllableStepDurations', () => {
    it('is the gap to the next note, and the last note runs to its length', () => {
        expect(syllableStepDurations(lane({ 0: undefined, 12: undefined, 24: 4 }))).toEqual([12, 12, 4]);
    });

    it('lets a last note with no length run to the end of the loop', () => {
        expect(syllableStepDurations(lane({ 0: undefined, 20: undefined }))).toEqual([20, 12]);
    });

    it('is empty for an empty lane', () => {
        expect(syllableStepDurations(lane({}))).toEqual([]);
    });
});

describe('syllablePriors', () => {
    it('gives one weight per phoneme the aligner sees', () => {
        const text = 'hold the lantern';
        expect(syllablePriors(text, [4, 2, 6, 4])).toHaveLength(g2pText(text).length);
    });

    it('sizes each syllable by its note: a long note gets the long vowel', () => {
        // "la la": L AE | L AE — two syllables on notes of 4 and 12 steps.
        expect(g2pText('la la')).toEqual(['L', 'AE', 'L', 'AE']);
        const [c1, v1, c2, v2] = syllablePriors('la la', [4, 12])!;
        expect(c1 + v1).toBeCloseTo(4);
        expect(c2 + v2).toBeCloseTo(12);
        expect(v1).toBeGreaterThan(c1);
        expect(v2).toBeGreaterThan(v1 * 2);
    });

    it('spreads syllables across notes when the counts differ', () => {
        const priors = syllablePriors('la la la la', [8, 8]);
        expect(priors).toBeDefined();
        expect(priors!.every((w) => w > 0)).toBe(true);
    });

    it('has nothing to go on with no notes or no vowels', () => {
        expect(syllablePriors('hello', [])).toBeUndefined();
        expect(syllablePriors('', [4])).toBeUndefined();
    });
});

describe('hasVocalPhrase', () => {
    it('skips empty and placeholder phrases', () => {
        expect(hasVocalPhrase('')).toBe(false);
        expect(hasVocalPhrase('   ')).toBe(false);
        expect(hasVocalPhrase('Hello World')).toBe(false);
        expect(hasVocalPhrase(undefined)).toBe(false);
        expect(hasVocalPhrase('hold the lantern')).toBe(true);
    });
});
