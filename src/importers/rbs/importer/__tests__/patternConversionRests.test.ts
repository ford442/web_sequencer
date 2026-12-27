import { describe, expect, it } from 'vitest';
import { convertTb303ToPartSequence, expandPattern16To32 } from '../patternConversion';
import { parseDevlTb303Step, TB303_FLAG_ACCENT, TB303_FLAG_REST, TB303_FLAG_SLIDE, TB303_FLAG_TRANSPOSE_UP } from '../../devlLayout';
import type { ImporterContext } from '../importerContext';
import type { RbsImportOptions, Tb303Step } from '../../types';

function ctx(): ImporterContext {
    return {
        options: {} as RbsImportOptions,
        stepStats: { slideCount: 0, accentCount: 0, tieCount: 0, totalSteps: 0 },
    };
}

/** 16 DEVL steps: a note at 0, a rest with pitch 7 (transpose up, accent) at 1, a note at 2, plain rests after. */
function devlSteps(): Tb303Step[] {
    return Array.from({ length: 16 }, (_, s) => {
        if (s === 0 || s === 2) return parseDevlTb303Step(s, 0, 0);
        if (s === 1) return parseDevlTb303Step(s, 7, TB303_FLAG_REST | TB303_FLAG_ACCENT | TB303_FLAG_TRANSPOSE_UP);
        return parseDevlTb303Step(s, 4, TB303_FLAG_REST);
    });
}

describe('RBS rest steps → PartSequence.rests', () => {
    it('16 steps: a rest keeps its pitch, transpose and accent; note-off half a step on', () => {
        const seq = convertTb303ToPartSequence(ctx(), { steps: devlSteps() }, 16, false);
        expect(seq.steps[1]).toBeNull();
        expect(seq.rests?.[0]).toBeNull();
        expect(seq.rests?.[1]).toEqual({ note: 'G3', velocity: 1, length: 0.5 });
        expect(seq.rests?.[3]).toEqual({ note: 'E2', velocity: 0.75, length: 0.5 });
        expect(seq.rests).toHaveLength(16);
    });

    it('32 steps from a 16-step pattern repeat the rests with the notes', () => {
        const seq = convertTb303ToPartSequence(ctx(), { steps: devlSteps() }, 32, false);
        expect(seq.rests).toHaveLength(32);
        expect(seq.rests?.[17]).toEqual(seq.rests?.[1]);
        expect(seq.rests?.[17]).not.toBe(seq.rests?.[1]);
    });

    it('16 → 32 expansion puts a rest on the first sub-step, note-off one sub-step on', () => {
        const seq = expandPattern16To32(ctx(), devlSteps(), false);
        expect(seq.rests?.[2]).toMatchObject({ note: 'G3', length: 1 });
        expect(seq.rests?.[3]).toBeNull();
        expect(seq.rests?.[6]).toMatchObject({ note: 'E2', velocity: 0.75, length: 1 });
    });

    it('a pattern without kept rest pitches (legacy format) has no rests field', () => {
        const legacy = devlSteps().map((s) => ({ ...s, restPitch: undefined }));
        expect('rests' in convertTb303ToPartSequence(ctx(), { steps: legacy }, 16, false)).toBe(false);
        expect('rests' in expandPattern16To32(ctx(), legacy, false)).toBe(false);
    });

    it('a sliding rest keeps its slide flag; a plain rest has no slide field', () => {
        const steps = devlSteps();
        steps[3] = parseDevlTb303Step(3, 4, TB303_FLAG_REST | TB303_FLAG_SLIDE);
        const seq = convertTb303ToPartSequence(ctx(), { steps }, 16, false);
        expect(seq.rests?.[3]).toEqual({ note: 'E2', velocity: 0.75, length: 0.5, slide: true });
        expect(seq.rests?.[1]).not.toHaveProperty('slide');
        expect(expandPattern16To32(ctx(), steps, false).rests?.[6]).toMatchObject({ note: 'E2', length: 1, slide: true });
        // A note's slide flag is counted; a rest's is not a note slide.
        expect(convertTb303ToPartSequence(ctx(), { steps }, 16, false).steps.some((n) => n?.slide)).toBe(false);
    });

    it('a tie step is not a rest', () => {
        const steps = devlSteps();
        steps[1] = { ...steps[1], tie: true };
        expect(convertTb303ToPartSequence(ctx(), { steps }, 16, false).rests?.[1]).toBeNull();
    });
});
