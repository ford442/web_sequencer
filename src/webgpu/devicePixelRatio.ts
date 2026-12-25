/**
 * The pixel ratio every 2D-page canvas draws at, and the one place that
 * notices when it changes: the window moved to another monitor, the page was
 * zoomed, or the quality setting switched.
 *
 * A `(resolution: Ndppx)` query only fires when the ratio enters or leaves N,
 * so one built for the starting ratio hears 1 → 2 but not 2 → 3. This one is
 * built again for the new ratio after every change. `resize` is checked too:
 * zooming fires it, and a fractional ratio may not match its own query.
 */
import { getGraphicsQuality, subscribeGraphicsQuality } from './graphicsQuality';

/** `low` stops here: a 3x phone or a 4K laptop fills far fewer pixels, at a small cost in sharpness. */
export const LOW_QUALITY_MAX_PIXEL_RATIO = 1.5;

/** Backing-store pixels per CSS pixel for a canvas drawn now. */
export function canvasPixelRatio(): number {
    const ratio = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    return getGraphicsQuality() === 'low' ? Math.min(ratio, LOW_QUALITY_MAX_PIXEL_RATIO) : ratio;
}

type PixelRatioListener = (ratio: number) => void;

const listeners = new Set<PixelRatioListener>();
let query: MediaQueryList | null = null;
let last = 1;
let unsubscribeQuality: (() => void) | null = null;

function arm(): void {
    query?.removeEventListener?.('change', check);
    query = typeof window.matchMedia === 'function'
        ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
        : null;
    query?.addEventListener?.('change', check);
}

function check(): void {
    arm();
    const next = canvasPixelRatio();
    if (next === last) return;
    last = next;
    for (const listener of [...listeners]) listener(next);
}

/** Call `listener` with the new `canvasPixelRatio()` each time it changes. Returns the unsubscribe. */
export function subscribeDevicePixelRatio(listener: PixelRatioListener): () => void {
    if (typeof window === 'undefined') return () => {};
    if (listeners.size === 0) {
        last = canvasPixelRatio();
        arm();
        window.addEventListener('resize', check);
        unsubscribeQuality = subscribeGraphicsQuality(check);
    }
    listeners.add(listener);
    return () => {
        if (!listeners.delete(listener) || listeners.size > 0) return;
        query?.removeEventListener?.('change', check);
        query = null;
        window.removeEventListener('resize', check);
        unsubscribeQuality?.();
        unsubscribeQuality = null;
    };
}
