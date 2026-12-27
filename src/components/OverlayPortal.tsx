/**
 * The layer overlays are drawn in: a portal on `document.body`.
 *
 * An overlay left where its owner is mounted inherits that owner's stacking
 * context. Inside `<main>` its z-index only counts inside `<main>`, so the
 * bottom bar covers it; inside a 3D Studio panel `position: fixed` is relative
 * to the panel's CSS transform. Put anything `fixed` behind this, and give it a
 * z-index token from tailwind.config.js (`z-popover`, `z-modal`, …).
 *
 * React events still bubble to the owner, and contexts still reach the content.
 */
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

export function OverlayPortal({ children }: { children: ReactNode }) {
    // The wrapper has no box; it gives back the text styles the app shell hands down.
    return createPortal(<div className="contents font-sans text-gray-200" data-overlay-layer="">{children}</div>, document.body);
}
