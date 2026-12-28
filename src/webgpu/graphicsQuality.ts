// User-selectable graphics quality, persisted next to the GPU power preference
// and shown in the Engine HUD. One setting for every canvas:
//
// - the 3D Studio picks its render settings from it (studio3d/studioProfile.ts),
//   `auto` starts in the middle and adapts to the frame rate it gets, and only
//   `high` keeps animating while the transport plays;
// - the 2D-page canvases (knobs, LEDs, waveforms, roll, curves) draw at the
//   display's pixel ratio, capped on `low` (webgpu/devicePixelRatio.ts).
//
// Takes effect at once: subscribers redraw, nothing needs a reload.

export type GraphicsQuality = 'auto' | 'high' | 'low';

export const GRAPHICS_QUALITIES: readonly GraphicsQuality[] = ['auto', 'high', 'low'];

export const DEFAULT_GRAPHICS_QUALITY: GraphicsQuality = 'auto';

export const GRAPHICS_QUALITY_STORAGE_KEY = 'hyphon.graphicsQuality';

export function parseGraphicsQuality(raw: string | null): GraphicsQuality | null {
    return raw === 'auto' || raw === 'high' || raw === 'low' ? raw : null;
}

const listeners = new Set<() => void>();
/** Read from storage on first use; kept here so the choice holds without localStorage too. */
let current: GraphicsQuality | null = null;

export function getGraphicsQuality(): GraphicsQuality {
    if (current === null) {
        try {
            current = parseGraphicsQuality(localStorage.getItem(GRAPHICS_QUALITY_STORAGE_KEY));
        } catch {
            /* localStorage unavailable (worker, private mode) */
        }
        current ??= DEFAULT_GRAPHICS_QUALITY;
    }
    return current;
}

export function setGraphicsQuality(quality: GraphicsQuality): void {
    if (getGraphicsQuality() === quality) return;
    current = quality;
    try {
        localStorage.setItem(GRAPHICS_QUALITY_STORAGE_KEY, quality);
    } catch {
        /* localStorage unavailable */
    }
    for (const listener of [...listeners]) listener();
}

/** useSyncExternalStore-compatible, with `getGraphicsQuality` as the snapshot. */
export function subscribeGraphicsQuality(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** @internal Forget the cached choice, so the next read comes from storage. */
export function resetGraphicsQualityForTests(): void {
    current = null;
    listeners.clear();
}
