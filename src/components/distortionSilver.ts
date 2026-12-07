/**
 * The C++ distortion's look (#1663): brushed metal silver with a rainbow edge, the
 * C++ panel's colours. Inline styles because a gradient that follows a rounded
 * border is not something Tailwind classes can spell: a transparent border over a
 * `border-box` background layer shows that layer as the edge (`border-image` would
 * square the corners off).
 *
 * Plain values, no React: `DistortionControls` applies them and the tests read them.
 */

import type { CSSProperties } from 'react';

/** The seven bands of the rainbow edge: red to magenta, left to right. */
export const RAINBOW_EDGE = 'linear-gradient(90deg, #ef4444, #f97316, #eab308, #22c55e, #06b6d4, #6366f1, #d946ef)';

/** Fine vertical grain, the brushed look. */
export const BRUSHED_GRAIN = 'repeating-linear-gradient(90deg, rgba(255,255,255,0.10) 0px, rgba(255,255,255,0) 1px, rgba(0,0,0,0.07) 2px, rgba(0,0,0,0) 3px)';

/** Polished steel: a bright band just above the middle, darker below. */
export const STEEL_SHEEN = 'linear-gradient(180deg, #e5e7eb 0%, #b6bac2 48%, #d4d7dd 52%, #9ca1ab 100%)';

/** A selected key: gunmetal, lit from above. */
export const GUNMETAL_KEY = 'linear-gradient(180deg, #52525b, #18181b)';

/**
 * The panel: grain over sheen (both clipped to the padding box) over the rainbow
 * (clipped to the border box, so it only shows in the transparent border).
 */
export const SILVER_PANEL_STYLE: CSSProperties = {
    border: '1.5px solid transparent',
    backgroundImage: [BRUSHED_GRAIN, STEEL_SHEEN, RAINBOW_EDGE].join(', '),
    backgroundOrigin: 'border-box',
    backgroundClip: 'padding-box, padding-box, border-box',
};

/** The selected source button: gunmetal with the same rainbow as its lip. */
export const SILVER_KEY_STYLE: CSSProperties = {
    border: '1.5px solid transparent',
    backgroundImage: `${GUNMETAL_KEY}, ${RAINBOW_EDGE}`,
    backgroundOrigin: 'border-box',
    backgroundClip: 'padding-box, border-box',
};
