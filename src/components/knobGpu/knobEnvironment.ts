/** Page events that change what the shared knob loop has to draw. */

import { subscribeReducedMotion } from '../knobMotion';

export interface KnobEnvironmentHandlers {
    onHidden: () => void;
    onVisible: () => void;
    /** Every knob needs a new frame (device pixel ratio or motion policy changed). */
    onRepaint: () => void;
}

/** Listen for the page's lifetime: the knob context is a singleton and never stops. */
export function watchKnobEnvironment({ onHidden, onVisible, onRepaint }: KnobEnvironmentHandlers): void {
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) onHidden();
        else onVisible();
    });

    // media query for resolution changes when dragging across monitors
    const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onRepaint);
    } else {
        window.addEventListener('resize', onRepaint);
    }

    // Policy change: all knobs need a static (or newly animated) frame.
    subscribeReducedMotion(onRepaint);
}
