/**
 * Gesture → intent for a sequencer step. Touch rows run the real recogniser
 * (`TouchStepGesture`), so a row says what a finger does, not what an event is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    longPressToggleEvent, resetTouchStepGesturesForTests, tapToggleEvent,
    TOUCH_LONG_PRESS_MS, TOUCH_TAP_SLOP_PX, TouchStepGesture,
} from '@/components/sequencer/stepTouchGesture';
import { stepIntent, type StepIntent, type StepPress, type StepTarget } from '../stepIntent';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
    resetTouchStepGesturesForTests();
    vi.useRealTimers();
});

/** The presses the step's toggle gets while `act` moves finger 1 on it. */
function touchPresses(act: (g: TouchStepGesture) => void): StepPress[] {
    const presses: StepPress[] = [];
    act(new TouchStepGesture({
        pointerId: 1, x: 0, y: 0, scroll: () => {},
        onTap: () => presses.push(tapToggleEvent()),
        onLongPress: () => presses.push(longPressToggleEvent()),
    }));
    return presses;
}
const click = (mods: Partial<StepPress> = {}): StepPress[] => [{ altKey: false, ctrlKey: false, metaKey: false, ...mods }];

const GESTURES = {
    tap: () => touchPresses((g) => g.up(1)),
    'tap that wobbles inside the slop': () => touchPresses((g) => { g.move(1, TOUCH_TAP_SLOP_PX - 1, 0); g.up(1); }),
    swipe: () => touchPresses((g) => { g.move(1, 80, 0); g.up(1); }),
    'swipe, then held still': () => touchPresses((g) => { g.move(1, 80, 0); vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS * 2); g.up(1); }),
    'long-press': () => touchPresses((g) => { vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS); g.up(1); }),
    'tap, second finger already down': () => {
        document.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, pointerType: 'touch', isPrimary: true }));
        return touchPresses((g) => g.up(1));
    },
    'second finger lands during the press': () => touchPresses((g) => {
        document.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, pointerType: 'touch' }));
        vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS * 2);
        g.up(1);
    }),
    click: () => click(),
    'Alt-click': () => click({ altKey: true }),
    'Ctrl-click': () => click({ ctrlKey: true }),
    'Cmd-click': () => click({ metaKey: true }),
    'Ctrl + Alt-click': () => click({ altKey: true, ctrlKey: true }),
} satisfies Record<string, () => StepPress[]>;

const EMPTY_303: StepTarget = { track: 'bass2', hasNote: false };
const NOTE_303: StepTarget = { track: 'bass2', hasNote: true };
const EMPTY_DRUM: StepTarget = { track: 'kick', hasNote: false };
const EMPTY_SAMPLER: StepTarget = { track: 'sampler', hasNote: false, canPaintPhonemes: true };
const NOTE_SAMPLER: StepTarget = { track: 'sampler', hasNote: true, canPaintPhonemes: true };

type Row = [gesture: keyof typeof GESTURES, on: string, target: StepTarget, intents: StepIntent[]];

describe('step gesture → intent', () => {
    it.each<Row>([
        ['tap', 'an empty step', EMPTY_303, ['add-note']],
        ['tap', 'a note', NOTE_303, ['select']],
        ['tap that wobbles inside the slop', 'an empty step', EMPTY_303, ['add-note']],

        ['swipe', 'an empty step', EMPTY_303, []],
        ['swipe', 'a note', NOTE_303, []],
        ['swipe, then held still', 'a note', NOTE_303, []],

        ['long-press', 'an empty 303 step', EMPTY_303, ['toggle-rest']],
        ['long-press', 'a note', NOTE_303, ['toggle-slide']],
        ['long-press', 'an empty drum step', EMPTY_DRUM, ['none']],
        ['long-press', 'a sampler note', NOTE_SAMPLER, ['paint-phonemes']],

        ['tap, second finger already down', 'an empty step', EMPTY_303, []],
        ['second finger lands during the press', 'an empty step', EMPTY_303, []],
        ['second finger lands during the press', 'a note', NOTE_303, []],

        ['click', 'an empty step', EMPTY_303, ['add-note']],
        ['click', 'a note', NOTE_303, ['select']],

        ['Alt-click', 'an empty SYNTH A step', { track: 'partA', hasNote: false }, ['toggle-rest']],
        ['Alt-click', 'an empty SYNTH B step', { track: 'partB', hasNote: false }, ['toggle-rest']],
        ['Alt-click', 'an empty BASS 2 step', EMPTY_303, ['toggle-rest']],
        ['Alt-click', 'a note', NOTE_303, ['toggle-slide']],
        ['Alt-click', 'an empty drum step', EMPTY_DRUM, ['none']],
        ['Alt-click', 'an empty sampler step', EMPTY_SAMPLER, ['none']],
        ['Alt-click', 'a sampler note', NOTE_SAMPLER, ['paint-phonemes']],
        ['Alt-click', 'a sampler note, no painter', { track: 'sampler', hasNote: true }, ['toggle-slide']],

        ['Ctrl-click', 'a note', NOTE_303, ['toggle-chord']],
        ['Cmd-click', 'a note', NOTE_303, ['toggle-chord']],
        ['Ctrl-click', 'an empty step', EMPTY_303, ['none']],
        ['Ctrl + Alt-click', 'a note', NOTE_303, ['toggle-slide']],
    ])('%s on %s', (gesture, _on, target, intents) => {
        expect(GESTURES[gesture]().map((press) => stepIntent(press, target))).toEqual(intents);
    });
});
