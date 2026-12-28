import { describe, expect, it } from 'vitest';
import { PassTracker, type PassPlan } from '../passTracker';

const STEP = 6000;

/** Feed song positions one step apart, from frame 0. */
function track(plan: PassPlan, positions: number[]) {
    const tracker = new PassTracker(plan);
    const states = positions.map((pos, i) => tracker.step(pos, i * STEP));
    return { tracker, states };
}
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

describe('PassTracker', () => {
    it('begins on its step and ends where the user stopped', () => {
        const { tracker, states } = track({ begin: { step: 0 }, end: null, loop: null }, range(0, 20));
        expect(states[0]).toBe('recording');
        expect(tracker.finish(17 * STEP + 100)).toEqual({
            passes: [{ startStep: 0, endStep: 18, startFrame: 0, complete: false }], lastStepFrame: 17 * STEP,
        });
    });

    it('waits for the next bar when REC is pressed mid-song', () => {
        const { tracker, states } = track({ begin: { everySteps: 16 }, end: null, loop: null }, range(21, 40));
        expect(states.slice(0, 11)).toEqual(Array(11).fill('waiting'));
        expect(tracker.finish(1e9).passes).toEqual([{ startStep: 32, endStep: 40, startFrame: 11 * STEP, complete: false }]);
    });

    it('punches in and out on the braces', () => {
        const { tracker, states } = track({ begin: { step: 32 }, end: 48, loop: null }, range(16, 60));
        expect(states[16]).toBe('recording');
        expect(states[32]).toBe('done');
        expect(states[40]).toBe('done');
        expect(tracker.finish(1e9).passes).toEqual([{ startStep: 32, endStep: 48, startFrame: 16 * STEP, complete: true }]);
    });

    it('makes a pass of every round of the loop', () => {
        const loop = { from: 16, to: 32 };
        const { tracker } = track({ begin: { step: 16 }, end: null, loop }, [...range(16, 32), ...range(16, 32), ...range(16, 20)]);
        expect(tracker.count).toBe(3);
        expect(tracker.finish(1e9)).toEqual({
            passes: [
                { startStep: 16, endStep: 32, startFrame: 0, complete: true },
                { startStep: 16, endStep: 32, startFrame: 16 * STEP, complete: true },
                { startStep: 16, endStep: 20, startFrame: 32 * STEP, complete: false },
            ],
            lastStepFrame: 35 * STEP,
        });
    });

    it('leaves out steps the clock posted but nobody heard', () => {
        const loop = { from: 0, to: 16 };
        const { tracker } = track({ begin: { step: 0 }, end: null, loop }, [...range(0, 16), 0]);
        // Stopped during the last step of the first round: the second was only posted.
        expect(tracker.finish(15 * STEP + 5000).passes).toEqual([{ startStep: 0, endStep: 16, startFrame: 0, complete: true }]);
        const early = track({ begin: { step: 0 }, end: null, loop: null }, [0, 1]).tracker;
        expect(early.finish(-1)).toEqual({ passes: [], lastStepFrame: null });
    });
});
