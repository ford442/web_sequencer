/**
 * Touch gestures on a sequencer step (docs/ui/MOBILE_UX.md, "Touch on steps").
 *
 * A mouse edits a step on pointerdown. A finger cannot: it lands on a step
 * whenever it scrolls or pinches the grid, so it would add a step every time.
 * On touch a step therefore decides on release:
 *
 * - **Tap** (lifted within {@link TOUCH_TAP_SLOP_PX} of where it landed, before
 *   the long-press): what a click does.
 * - **Long-press** (held still for {@link TOUCH_LONG_PRESS_MS}): holds the step.
 *   A knob another finger turns now writes a parameter lock on it. Lifted
 *   without that, it does what Alt + click does (slide on a note, the phoneme
 *   painter on a sampler step).
 * - **Drag** (moved past the slop first): scrolls the grid, edits nothing.
 *   Steps keep `touch-action: none` so that the timeline's own pinch-zoom
 *   still gets every pointer, so the drag scrolls the nearest scrollable
 *   ancestors itself.
 * - **A second finger** anywhere (a pinch) cancels every pending step gesture,
 *   whichever finger landed first: nothing is toggled and nothing scrolls
 *   until every finger is lifted. Two exceptions, for parameter locks: a finger
 *   landing on a knob ({@link LOCK_SURFACE}) makes the pending press a hold at
 *   once, and a step already held stays held, with any further step touched
 *   joining it.
 */

import { STEP_HOLD_MS } from '@/sequencer/paramLocks/stepHold';

/** How far (CSS px) a finger may move and still count as a tap. */
export const TOUCH_TAP_SLOP_PX = 10;
/** How long a still finger must stay down to count as a long-press. */
export const TOUCH_LONG_PRESS_MS = STEP_HOLD_MS;
/** Marks what a second finger may touch without ending a hold: the knob racks and the lock bar. */
export const LOCK_SURFACE = 'data-lock-surface';

/** The event shape a step toggle needs: real pointer / keyboard events and the long-press one all fit. */
export interface StepToggleEvent {
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
    preventDefault: () => void;
    stopPropagation: () => void;
}

/** What a tap sends to the step's toggle: a click without modifiers. */
export function tapToggleEvent(): StepToggleEvent {
    return { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() {}, stopPropagation() {} };
}

/** What a long-press sends to the step's toggle: Alt + click, for a finger. */
export function longPressToggleEvent(): StepToggleEvent {
    return { altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() {}, stopPropagation() {} };
}

export interface TouchStepGestureOptions {
    pointerId: number;
    x: number;
    y: number;
    /** The step the finger landed on; a drag scrolls its scrollable ancestors. */
    element?: Element | null;
    onTap: () => void;
    /** The finger lifted after a long-press that wrote no lock. */
    onLongPress: () => void;
    /** The step is held from now on. */
    onHold?: () => void;
    /** The hold ended. True when a knob used it: the long-press then does nothing else. */
    onHoldEnd?: () => boolean;
    /** Scrolls by the finger's movement (defaults to the element's scrollable ancestors). */
    scroll?: (dx: number, dy: number) => void;
}

/** Gestures whose finger is still down. */
const pending = new Set<TouchStepGesture>();
/** Every touch contact down anywhere on the page, step or not, by pointer id. */
const contacts = new Set<number>();

function onAnyPointerDown(e: PointerEvent): void {
    if (e.pointerType !== 'touch') return;
    // The first finger of a new touch: a contact still listed lost its pointerup.
    if (e.isPrimary) contacts.clear();
    contacts.add(e.pointerId);
    const onSurface = e.target instanceof Element && e.target.closest(`[${LOCK_SURFACE}]`) !== null;
    for (const g of pending) if (g.pointerId !== e.pointerId) g.secondFinger(onSurface);
}

function onAnyPointerUp(e: PointerEvent): void {
    if (e.pointerType === 'touch') contacts.delete(e.pointerId);
}

// Listens from the start, so a finger that lands off the steps before one on a step is counted too.
if (typeof document !== 'undefined') {
    document.addEventListener('pointerdown', onAnyPointerDown, true);
    document.addEventListener('pointerup', onAnyPointerUp, true);
    document.addEventListener('pointercancel', onAnyPointerUp, true);
}

/** True when a touch contact other than `pointerId` is down anywhere. */
function otherContactDown(pointerId: number): boolean {
    for (const id of contacts) if (id !== pointerId) return true;
    return false;
}

function scrollable(el: Element, axis: 'x' | 'y'): boolean {
    if (!(el instanceof HTMLElement)) return false;
    const overflow = getComputedStyle(el)[axis === 'x' ? 'overflowX' : 'overflowY'];
    if (overflow !== 'auto' && overflow !== 'scroll') return false;
    return axis === 'x' ? el.scrollWidth > el.clientWidth : el.scrollHeight > el.clientHeight;
}

function nearestScrollable(from: Element | null | undefined, axis: 'x' | 'y'): HTMLElement | null {
    for (let el = from?.parentElement ?? null; el; el = el.parentElement) {
        if (scrollable(el, axis)) return el;
    }
    return null;
}

/** Scrolls the nearest horizontally and vertically scrollable ancestors of `element` with the finger. */
export function scrollAncestors(element: Element | null | undefined): (dx: number, dy: number) => void {
    const sx = nearestScrollable(element, 'x');
    const sy = nearestScrollable(element, 'y');
    return (dx, dy) => {
        if (sx && dx) sx.scrollLeft -= dx;
        if (sy && dy) sy.scrollTop -= dy;
    };
}

/** One finger on one step, from pointerdown to pointerup / pointercancel. */
export class TouchStepGesture {
    readonly pointerId: number;
    private readonly startX: number;
    private readonly startY: number;
    private lastX: number;
    private lastY: number;
    private readonly element: Element | null;
    private readonly onTap: () => void;
    private readonly onLongPress: () => void;
    private readonly onHold: (() => void) | undefined;
    private readonly onHoldEnd: (() => boolean) | undefined;
    /** Held together with a knob or another step: a hold, not a long-press. */
    private locking = false;
    private scroll: ((dx: number, dy: number) => void) | null;
    private timer: ReturnType<typeof setTimeout> | null;
    private state: 'pressing' | 'scrolling' | 'held' | 'abandoned' | 'done' = 'pressing';

    constructor(options: TouchStepGestureOptions) {
        this.pointerId = options.pointerId;
        this.startX = this.lastX = options.x;
        this.startY = this.lastY = options.y;
        this.element = options.element ?? null;
        this.onTap = options.onTap;
        this.onLongPress = options.onLongPress;
        this.onHold = options.onHold;
        this.onHoldEnd = options.onHoldEnd;
        this.scroll = options.scroll ?? null;
        if ([...pending].some((g) => g.state === 'held')) {
            // Another step is held: this one joins it.
            for (const g of pending) g.secondFinger(true);
            pending.add(this);
            this.timer = null;
            this.locking = true;
            this.startHold();
            return;
        }
        // A finger already down anywhere makes this a pinch, not a tap.
        const multiTouch = pending.size > 0 || otherContactDown(this.pointerId);
        for (const g of pending) g.abandon();
        pending.add(this);
        this.timer = multiTouch ? null : setTimeout(() => this.startHold(), TOUCH_LONG_PRESS_MS);
        if (multiTouch) this.state = 'abandoned';
    }

    /** True while the finger is down and has not been cancelled. */
    get isActive(): boolean {
        return this.state !== 'done' && this.state !== 'abandoned';
    }

    move(pointerId: number, x: number, y: number): void {
        if (pointerId !== this.pointerId) return;
        const dx = x - this.lastX;
        const dy = y - this.lastY;
        this.lastX = x;
        this.lastY = y;
        if (this.state === 'pressing' && Math.hypot(x - this.startX, y - this.startY) > TOUCH_TAP_SLOP_PX) {
            this.clearTimer();
            this.state = 'scrolling';
            this.scroll ??= scrollAncestors(this.element);
            // The slop travelled before the drag was recognised scrolls too, so the grid follows the finger.
            this.scroll(x - this.startX, y - this.startY);
            return;
        }
        if (this.state === 'scrolling') this.scroll?.(dx, dy);
    }

    /** The finger lifted: a tap if it neither moved nor was held, a long-press if it was held for nothing. */
    up(pointerId: number): void {
        if (pointerId !== this.pointerId) return;
        const { state } = this;
        const used = this.finish();
        if (state === 'pressing') this.onTap();
        else if (state === 'held' && !used && !this.locking) this.onLongPress();
    }

    /** The browser or the component ended the gesture: nothing happens. */
    cancel(): void {
        this.finish();
    }

    /** Another finger came down: this gesture does nothing more, but stays tracked until its finger lifts. */
    abandon(): void {
        if (!this.isActive) return;
        this.clearTimer();
        this.state = 'abandoned';
    }

    /** Another finger came down, on a knob or the lock bar (`onSurface`) or anywhere else. */
    secondFinger(onSurface: boolean): void {
        if (this.state === 'held') {
            this.locking ||= onSurface;
        } else if (onSurface && this.state === 'pressing') {
            this.clearTimer();
            this.locking = true;
            this.startHold();
        } else {
            this.abandon();
        }
    }

    private startHold(): void {
        this.timer = null;
        if (this.state !== 'pressing') return;
        this.state = 'held';
        try {
            navigator.vibrate?.(10);
        } catch {
            // Vibration is a nicety; a browser that refuses it changes nothing.
        }
        this.onHold?.();
    }

    /** True when the gesture was a hold a knob used. */
    private finish(): boolean {
        const held = this.state === 'held';
        this.clearTimer();
        this.state = 'done';
        pending.delete(this);
        return held && (this.onHoldEnd?.() ?? false);
    }

    private clearTimer(): void {
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
    }
}

/** Ends every pending gesture and forgets every touch contact (tests). */
export function resetTouchStepGesturesForTests(): void {
    for (const g of [...pending]) g.cancel();
    contacts.clear();
}
