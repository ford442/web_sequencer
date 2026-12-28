import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { SvgStep } from '@/components/sequencer/SvgStep';
import {
    resetTouchStepGesturesForTests,
    TOUCH_LONG_PRESS_MS,
    TOUCH_TAP_SLOP_PX,
    TouchStepGesture,
    type StepToggleEvent,
} from '@/components/sequencer/stepTouchGesture';
import { stepHold } from '@/sequencer/paramLocks/stepHold';
import type { TrackKey } from '@/types';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
    resetTouchStepGesturesForTests();
    vi.useRealTimers();
});

function gesture(pointerId = 1, x = 0, y = 0) {
    const onTap = vi.fn();
    const onLongPress = vi.fn();
    const scroll = vi.fn();
    const g = new TouchStepGesture({ pointerId, x, y, onTap, onLongPress, scroll });
    return { g, onTap, onLongPress, scroll };
}

describe('TouchStepGesture', () => {
    it('taps when the finger lifts in place before the long-press', () => {
        const { g, onTap, onLongPress } = gesture();
        g.move(1, TOUCH_TAP_SLOP_PX - 1, 0);
        g.up(1);
        vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS * 2);
        expect(onTap).toHaveBeenCalledTimes(1);
        expect(onLongPress).not.toHaveBeenCalled();
    });

    it('long-presses once when held still, and then does not tap on release', () => {
        const { g, onTap, onLongPress } = gesture();
        vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS);
        g.up(1);
        expect(onLongPress).toHaveBeenCalledTimes(1);
        expect(onTap).not.toHaveBeenCalled();
    });

    it('scrolls with the finger and edits nothing once it moves past the slop', () => {
        const { g, onTap, onLongPress, scroll } = gesture(1, 100, 100);
        g.move(1, 100 - TOUCH_TAP_SLOP_PX - 5, 102);
        g.move(1, 60, 102);
        vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS * 2);
        g.up(1);
        expect(onTap).not.toHaveBeenCalled();
        expect(onLongPress).not.toHaveBeenCalled();
        expect(scroll.mock.calls).toEqual([[-TOUCH_TAP_SLOP_PX - 5, 2], [60 - (100 - TOUCH_TAP_SLOP_PX - 5), 0]]);
    });

    it('does nothing when the browser cancels the pointer', () => {
        const { g, onTap, onLongPress } = gesture();
        g.cancel();
        vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS * 2);
        g.up(1);
        expect(onTap).not.toHaveBeenCalled();
        expect(onLongPress).not.toHaveBeenCalled();
    });

    it('a second finger turns both into a pinch: no tap, no long-press', () => {
        const first = gesture(1);
        const second = gesture(2, 50, 0);
        vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS * 2);
        first.g.up(1);
        second.g.up(2);
        for (const f of [first, second]) {
            expect(f.onTap).not.toHaveBeenCalled();
            expect(f.onLongPress).not.toHaveBeenCalled();
        }
    });

    it('a second finger landing off the steps also cancels the pending tap', () => {
        const { g, onTap } = gesture(1);
        document.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, pointerType: 'touch' }));
        g.up(1);
        expect(onTap).not.toHaveBeenCalled();
    });

    it('a step touched while another finger is already down off the steps does nothing', () => {
        document.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, pointerType: 'touch', isPrimary: true }));
        const { g, onTap, onLongPress } = gesture(1);
        vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS * 2);
        g.up(1);
        expect(onTap).not.toHaveBeenCalled();
        expect(onLongPress).not.toHaveBeenCalled();
    });

    it('taps again once every other finger has lifted', () => {
        document.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, pointerType: 'touch', isPrimary: true }));
        document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, pointerType: 'touch' }));
        const { g, onTap } = gesture(1);
        g.up(1);
        expect(onTap).toHaveBeenCalledTimes(1);
    });

    it('ignores another pointer\'s moves and lifts', () => {
        const { g, onTap } = gesture(1);
        g.move(9, 500, 500);
        g.up(9);
        expect(onTap).not.toHaveBeenCalled();
        g.up(1);
        expect(onTap).toHaveBeenCalledTimes(1);
    });
});

describe('SvgStep on touch', () => {
    const renderStep = (active = false) => {
        const onToggle = vi.fn<(k: TrackKey, i: number, e: StepToggleEvent) => void>();
        const onEditLength = vi.fn();
        const refs = { current: [] as (SVGGElement | null)[] };
        const utils = render(
            <svg>
                <SvgStep
                    stepIndex={3}
                    active={active}
                    refsArray={refs}
                    rowLabel="Bass"
                    rowKey={'bass303' as TrackKey}
                    onToggle={onToggle}
                    onRightMouseDown={vi.fn()}
                    onEditLength={onEditLength}
                />
            </svg>,
        );
        return { step: utils.getByTestId('step-bass303-3'), onToggle, onEditLength };
    };
    const touch = { pointerId: 4, pointerType: 'touch', clientX: 10, clientY: 10, isPrimary: true };

    it('adds nothing when a finger lands, and toggles once on a tap', () => {
        const { step, onToggle, onEditLength } = renderStep();
        fireEvent.pointerDown(step, touch);
        expect(onToggle).not.toHaveBeenCalled();
        fireEvent.pointerUp(step, touch);
        expect(onToggle).toHaveBeenCalledTimes(1);
        expect(onToggle.mock.calls[0][0]).toBe('bass303');
        expect(onToggle.mock.calls[0][1]).toBe(3);
        expect(onToggle.mock.calls[0][2].altKey).toBe(false);
        expect(onEditLength).not.toHaveBeenCalled();
    });

    it('a swipe across the step edits nothing', () => {
        const { step, onToggle } = renderStep();
        fireEvent.pointerDown(step, touch);
        fireEvent.pointerMove(step, { ...touch, clientX: 80 });
        fireEvent.pointerUp(step, { ...touch, clientX: 80 });
        expect(onToggle).not.toHaveBeenCalled();
    });

    it('a long-press sends the Alt + click toggle when the finger lifts', () => {
        const { step, onToggle } = renderStep(true);
        fireEvent.pointerDown(step, touch);
        vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS);
        // The step is held first: a knob turned now would lock it instead.
        expect(onToggle).not.toHaveBeenCalled();
        expect(step.hasAttribute('data-held')).toBe(true);
        fireEvent.pointerUp(step, touch);
        expect(step.hasAttribute('data-held')).toBe(false);
        expect(onToggle).toHaveBeenCalledTimes(1);
        expect(onToggle.mock.calls[0][2].altKey).toBe(true);
    });

    it('a long-press that locked a knob does nothing else to the step', () => {
        const { step, onToggle } = renderStep(true);
        fireEvent.pointerDown(step, touch);
        vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS);
        stepHold.use(); // what a knob does when it writes to the held steps
        fireEvent.pointerUp(step, touch);
        expect(onToggle).not.toHaveBeenCalled();
        expect(stepHold.shown()).toEqual([]);
    });

    it('a cancelled touch edits nothing', () => {
        const { step, onToggle } = renderStep();
        fireEvent.pointerDown(step, touch);
        fireEvent.pointerCancel(step, touch);
        vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS * 2);
        expect(onToggle).not.toHaveBeenCalled();
    });

    it('the mouse still toggles on press, as before', () => {
        const { step, onToggle } = renderStep(true);
        fireEvent.pointerDown(step, { pointerId: 1, pointerType: 'mouse', button: 0 });
        expect(onToggle).toHaveBeenCalledTimes(1);
    });
});
