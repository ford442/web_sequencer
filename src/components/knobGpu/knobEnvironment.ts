/** Page events that change what the shared knob loop has to draw. */

import { subscribeReducedMotion } from '../knobMotion';
import { subscribeDevicePixelRatio } from '../../webgpu/devicePixelRatio';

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

    // Another monitor, page zoom, or a lower quality setting.
    subscribeDevicePixelRatio(onRepaint);

    // Policy change: all knobs need a static (or newly animated) frame.
    subscribeReducedMotion(onRepaint);
}
