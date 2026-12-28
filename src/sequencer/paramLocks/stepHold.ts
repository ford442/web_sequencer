/**
 * The steps being held, for the "hold a step, turn a knob" gesture
 * (docs/automation.md, "Parameter locks"). A small store outside React: the
 * steps report presses, `captureKnob` asks what is held, and the lock bar and
 * the knob racks listen.
 *
 * A press counts as a hold straight away (a MIDI knob can turn under it), but
 * only *shows* after {@link STEP_HOLD_MS}, or once a knob used it, so a click
 * never flashes the lock UI. A mouse has one pointer and needs it for the
 * knob: held that long, its step latches and stays held after the button is up.
 */

import type { TrackKey } from '../../types';
import { writeStep } from '../stepEdit/stepEdits';
import { lockHost } from './lockHost';

/** How long a press lasts before it shows as a hold (and a mouse press latches). Touch uses the same time. */
export const STEP_HOLD_MS = 500;

export interface HeldStep {
    readonly track: TrackKey;
    readonly step: number;
}

interface Hold extends HeldStep {
    readonly element: Element | null;
    shown: boolean;
    used: boolean;
    /** Takes back the note this press put on an empty step. */
    revert: (() => void) | null;
    timer: ReturnType<typeof setTimeout> | null;
}

const holds = new Map<string, Hold>();
const listeners = new Set<() => void>();
let shownSteps: readonly HeldStep[] = [];
let version = 0;

const latchId = (track: TrackKey, step: number): string => `latch:${track}:${step}`;
const isLatch = (id: string): boolean => id.startsWith('latch:');

function publish(): void {
    const next: HeldStep[] = [];
    for (const { track, step, shown } of holds.values()) {
        if (shown && !next.some((h) => h.track === track && h.step === step)) next.push({ track, step });
    }
    if (next.length !== shownSteps.length || next.some((h, i) => h.track !== shownSteps[i].track || h.step !== shownSteps[i].step)) shownSteps = next;
    notify();
}

function notify(): void {
    version++;
    for (const listener of listeners) listener();
}

function mark(hold: Hold, on: boolean): void {
    if (on) hold.element?.setAttribute('data-held', '');
    else if (![...holds.values()].some((h) => h !== hold && h.shown && h.element === hold.element)) hold.element?.removeAttribute('data-held');
}

function show(hold: Hold): void {
    if (hold.shown) return;
    hold.shown = true;
    mark(hold, true);
    publish();
}

function add(id: string, target: HeldStep, element: Element | null, shown: boolean): Hold {
    drop(id);
    const hold: Hold = { ...target, element, shown: false, used: false, revert: null, timer: null };
    holds.set(id, hold);
    listenToKeys(true);
    if (shown) show(hold);
    return hold;
}

function drop(id: string): Hold | null {
    const hold = holds.get(id);
    if (!hold) return null;
    if (hold.timer) clearTimeout(hold.timer);
    holds.delete(id);
    if (hold.shown) {
        mark(hold, false);
        publish();
    }
    if (holds.size === 0) listenToKeys(false);
    return hold;
}

/** Run `edit` (the press's own toggle); if it put a note on the empty step, return how to take it back. */
function revertible({ track, step }: HeldStep, edit: () => void): (() => void) | null {
    const host = lockHost();
    const before = host?.sequence(track);
    edit();
    const after = host?.sequence(track);
    if (!host || !before || !after || before.steps[step] || !after.steps[step]) return null;
    return () => {
        const now = host.sequence(track);
        if (now === after) host.commit(track, before);
        else if (now.steps[step]) host.commit(track, writeStep(now, step, null));
    };
}

/** Release what a key press holds when the key goes up, wherever focus went meanwhile. */
function onKeyUp(e: KeyboardEvent): void {
    stepHold.release(`key:${e.code}`);
}

function onKeyDown(e: KeyboardEvent): void {
    // The held key repeats into whatever has focus by now (a knob, the transport).
    const repeat = e.repeat && holds.has(`key:${e.code}`);
    const clear = (e.key === 'Delete' || e.key === 'Backspace') && shownSteps.length > 0;
    const end = e.key === 'Escape' && stepHold.isLatched();
    if (!repeat && !clear && !end) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (end) stepHold.clear();
    else if (clear) stepHold.onClear?.();
}

const onBlur = (): void => {
    for (const id of [...holds.keys()]) if (!isLatch(id)) drop(id);
};

let listening = false;
function listenToKeys(on: boolean): void {
    if (on === listening || typeof window === 'undefined') return;
    listening = on;
    if (on) {
        window.addEventListener('keyup', onKeyUp, true);
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('blur', onBlur);
    } else {
        window.removeEventListener('keyup', onKeyUp, true);
        window.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('blur', onBlur);
    }
}

export const stepHold = {
    /** Delete / Backspace over a held step (set by the lock actions). */
    onClear: null as (() => void) | null,

    /**
     * A mouse button or key went down on a step. `toggle` is what the press
     * does to the step by itself; if the press turns into a hold on an empty
     * step, the note it added is taken back.
     */
    press(id: string, target: HeldStep, element: Element | null, toggle: () => void, latches: boolean): void {
        const revert = revertible(target, toggle);
        const hold = add(id, target, element, false);
        hold.revert = revert;
        hold.timer = setTimeout(() => {
            hold.timer = null;
            hold.revert?.();
            hold.revert = null;
            if (latches) {
                drop(id);
                stepHold.latch(target, element);
            } else {
                show(hold);
            }
        }, STEP_HOLD_MS);
    },

    /** A finger is holding a step (its own gesture decided so): shown at once. */
    hold(id: string, target: HeldStep, element: Element | null): void {
        add(id, target, element, true);
    },

    /** The press ended. True when a knob wrote a lock under it. */
    release(id: string): boolean {
        return drop(id)?.used ?? false;
    },

    latch(target: HeldStep, element: Element | null): void {
        add(latchId(target.track, target.step), target, element, true);
    },

    has(id: string): boolean {
        return holds.has(id);
    },

    isLatched(): boolean {
        for (const id of holds.keys()) if (isLatch(id)) return true;
        return false;
    },

    /** While steps are latched, a click on a step adds it to them or takes it off. */
    toggleLatch(target: HeldStep, element: Element | null): void {
        if (!drop(latchId(target.track, target.step))) stepHold.latch(target, element);
    },

    /** The steps a knob writes to now. Marks them used, which also takes back a note their press added. */
    use(): readonly HeldStep[] {
        if (holds.size === 0) return [];
        for (const hold of holds.values()) {
            hold.used = true;
            hold.revert?.();
            hold.revert = null;
            show(hold);
        }
        return shownSteps;
    },

    /** The held steps the UI shows; the same array until they change. */
    shown(): readonly HeldStep[] {
        return shownSteps;
    },

    clear(): void {
        for (const id of [...holds.keys()]) drop(id);
    },

    /** Told when a hold shows or ends, and when a lock under it changes. */
    subscribe: (listener: () => void): (() => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
    },

    /** The pattern changed: what the held steps have locked may have too. */
    patternChanged(): void {
        if (shownSteps.length > 0) notify();
    },

    /** Goes up on every change listeners hear about. */
    version: (): number => version,
};
