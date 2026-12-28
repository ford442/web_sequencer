/** Hold a step and turn a knob; REC + PLAY and turn a knob: what lands in the pattern, and what does not. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PartSequence, Pattern, TrackKey } from '@/types';
import { automationStore } from '@/stores/automationStore';
import { trackSequence, withTrackSequence } from '../../stepEdit/stepEdits';
import { captureKnob, clearHeldLocks, clearParamLocks, clearPatternLocks, heldLockValue, heldLocks, toggleLockSmooth } from '../knobCapture';
import { bindLockHost } from '../lockHost';
import { locksAt } from '../locks';
import { MOTION_TAIL_MS, motionRecorder } from '../motionRecorder';
import { STEP_HOLD_MS, stepHold } from '../stepHold';

const part = (): PartSequence => ({ steps: Array<null>(16).fill(null) });
const createEmptyPattern = (): Pattern => ({
    partA: part(), partB: part(), bass2: part(), kick: part(), snare: part(), closedHat: part(), openHat: part(),
    sampler: Array.from({ length: 8 }, part),
});

let pattern: Pattern;
let commits: TrackKey[];
let unbind: () => void;
const BANK = 2;

beforeEach(() => {
    vi.useFakeTimers();
    pattern = createEmptyPattern();
    commits = [];
    unbind = bindLockHost({
        sequence: (track) => trackSequence(pattern, track, BANK),
        commit: (track, seq) => {
            commits.push(track);
            pattern = withTrackSequence(pattern, track, BANK, seq);
        },
        pattern: () => pattern,
        commitPattern: (next, tracks) => {
            commits.push(...tracks);
            pattern = next;
        },
    });
});
afterEach(() => {
    stepHold.clear();
    motionRecorder.setActive(false);
    motionRecorder.grab(false);
    automationStore.reset();
    unbind();
    vi.useRealTimers();
});

const toggleNote = (track: Exclude<TrackKey, 'sampler'>, step: number) => () => {
    const steps = [...pattern[track].steps];
    steps[step] = steps[step] ? null : { note: 'C3', velocity: 1 };
    pattern = { ...pattern, [track]: { ...pattern[track], steps } };
};

describe('hold a step, turn a knob', () => {
    it('writes the lock on every held step and says the patch is not to move', () => {
        stepHold.hold('touch:1', { track: 'partA', step: 0 }, null);
        stepHold.hold('touch:2', { track: 'partA', step: 4 }, null);
        expect(captureKnob('synthA', 'filterCutoff', 0.75)).toBe(true);
        expect(locksAt(pattern.partA, 0)).toEqual({ filterCutoff: 0.75 });
        expect(locksAt(pattern.partA, 4)).toEqual({ filterCutoff: 0.75 });
        expect(heldLockValue('synthA', 'filterCutoff')).toBe(0.75);

        stepHold.release('touch:1');
        expect(stepHold.release('touch:2')).toBe(true);
        expect(heldLockValue('synthA', 'filterCutoff')).toBeUndefined();
        expect(captureKnob('synthA', 'filterCutoff', 0.1)).toBe(false);
    });

    it('locks the knob\'s own part at that step, whichever row is held', () => {
        stepHold.hold('touch:1', { track: 'kick', step: 3 }, null);
        captureKnob('synthB', 'decay', 0.4);
        captureKnob('sampler', 'volume', 0.2);
        expect(locksAt(pattern.partB, 3)).toEqual({ decay: 0.4 });
        expect(locksAt(pattern.sampler[BANK], 3)).toEqual({ volume: 0.2 });
        expect(pattern.kick.locks).toBeUndefined();
    });

    it('leaves a knob a step cannot lock to the patch', () => {
        stepHold.hold('touch:1', { track: 'bass2', step: 3 }, null);
        expect(captureKnob('bass2', 'waveform', 1)).toBe(false);
    });

    it('a click still toggles, a mouse hold latches and takes back the note it added', () => {
        stepHold.press('mouse:1', { track: 'partA', step: 2 }, null, toggleNote('partA', 2), true);
        expect(pattern.partA.steps[2]).not.toBeNull();
        expect(stepHold.shown()).toEqual([]); // a click never flashes the lock bar
        stepHold.release('mouse:1');
        vi.advanceTimersByTime(STEP_HOLD_MS * 2);
        expect(pattern.partA.steps[2]).not.toBeNull();
        expect(stepHold.isLatched()).toBe(false);

        stepHold.press('mouse:1', { track: 'partA', step: 6 }, null, toggleNote('partA', 6), true);
        vi.advanceTimersByTime(STEP_HOLD_MS);
        expect(pattern.partA.steps[6]).toBeNull();
        stepHold.release('mouse:1');
        expect(stepHold.shown()).toEqual([{ track: 'partA', step: 6 }]);
        stepHold.toggleLatch({ track: 'partA', step: 7 }, null);
        expect(captureKnob('synthA', 'filterResonance', 0.5)).toBe(true);
        expect(locksAt(pattern.partA, 7)).toEqual({ filterResonance: 0.5 });
    });

    it('a MIDI knob under a quick press locks at once, without leaving a note', () => {
        stepHold.press('key:Enter', { track: 'partA', step: 2 }, null, toggleNote('partA', 2), false);
        expect(captureKnob('synthA', 'filterCutoff', 0.3)).toBe(true);
        expect(pattern.partA.steps[2]).toBeNull();
        expect(locksAt(pattern.partA, 2)).toEqual({ filterCutoff: 0.3 });
    });

    it('Escape ends a latch; Delete clears what the held steps have locked', () => {
        stepHold.latch({ track: 'partA', step: 1 }, null);
        captureKnob('synthA', 'filterCutoff', 0.3);
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' }));
        expect(pattern.partA.locks).toBeUndefined();
        expect(stepHold.isLatched()).toBe(true);
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        expect(stepHold.isLatched()).toBe(false);
    });

    it('clears per step, per parameter and per pattern', () => {
        const hold = (step: number) => { stepHold.clear(); stepHold.latch({ track: 'partA', step }, null); };
        for (const step of [0, 4]) {
            hold(step);
            captureKnob('synthA', 'filterCutoff', 0.3);
            captureKnob('kick', 'pitch', 0.6);
        }
        expect(heldLocks()).toEqual([
            { track: 'partA', param: 'filterCutoff', value: 0.3, smooth: false },
            { track: 'kick', param: 'pitch', value: 0.6, smooth: false },
        ]);
        toggleLockSmooth('partA', 'filterCutoff');
        expect(pattern.partA.locks!.filterCutoff.smooth).toBe(true);
        clearHeldLocks({ track: 'kick', param: 'pitch' });
        expect(locksAt(pattern.kick, 4)).toBeNull();
        expect(locksAt(pattern.kick, 0)).toEqual({ pitch: 0.6 });
        clearParamLocks('partA', 'filterCutoff');
        expect(pattern.partA.locks).toBeUndefined();
        hold(9);
        captureKnob('sampler', 'drive', 0.5);
        commits = [];
        clearPatternLocks();
        expect(commits).toEqual(['kick', 'sampler']);
        expect(pattern).toEqual(createEmptyPattern());
    });
});

describe('motion record', () => {
    const play = (step: number) => { pattern = motionRecorder.advance(pattern, BANK, () => step); };

    it('writes the steps a moving knob crosses, and nothing once it is let go', () => {
        motionRecorder.setActive(true);
        play(0);
        motionRecorder.grab(true);
        expect(captureKnob('synthA', 'filterCutoff', 0.2)).toBe(true);
        play(1); // standing still, still held
        captureKnob('synthA', 'filterCutoff', 0.6);
        play(2);
        motionRecorder.grab(false);
        play(3);
        expect(pattern.partA.locks!.filterCutoff.values.slice(0, 4)).toEqual([0.2, 0.6, 0.6, null]);
    });

    it('a source with no release stops writing after a moment', () => {
        motionRecorder.setActive(true);
        play(0);
        captureKnob('synthA', 'filterCutoff', 0.2);
        play(1);
        vi.advanceTimersByTime(MOTION_TAIL_MS + 1);
        play(2);
        expect(pattern.partA.locks!.filterCutoff.values.slice(0, 3)).toEqual([0.2, 0.2, null]);
    });

    it('records only while on, only into the pattern on screen, and leaves armed parameters to their lane', () => {
        play(0);
        expect(captureKnob('synthA', 'filterCutoff', 0.2)).toBe(false);
        motionRecorder.setActive(true);
        motionRecorder.advance(createEmptyPattern(), BANK, () => 1); // another slot plays
        expect(captureKnob('synthA', 'filterCutoff', 0.2)).toBe(false);
        play(2);
        automationStore.armParameter('synthA', 'filterCutoff');
        expect(captureKnob('synthA', 'filterCutoff', 0.2)).toBe(false);
        expect(captureKnob('synthA', 'filterResonance', 0.2)).toBe(true);
        expect(Object.keys(pattern.partA.locks!)).toEqual(['filterResonance']);
    });
});
