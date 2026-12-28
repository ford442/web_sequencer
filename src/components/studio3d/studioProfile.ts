/**
 * What the 3D Studio draws at each graphics quality, when it animates, and how
 * `auto` finds the resolution a machine can hold. Pure, so all are tested
 * without a GPU.
 */
import type { GraphicsQuality } from '../../webgpu/graphicsQuality';
import type { GpuPowerPreference } from '../../webgpu/powerPreference';

export interface StudioProfile {
    /** Render resolution, in canvas pixels per CSS pixel. `auto` moves between the two. */
    minDpr: number;
    maxDpr: number;
    /** Real shadows from the key light; the soft ones under the panels are always there. */
    shadows: boolean;
    /** Fixed when the WebGL context is made: a change makes a new one. */
    antialias: boolean;
    /** Texture size of the soft shadows, which are drawn once and kept. */
    contactShadowSize: number;
    stars: number;
}

/** Past 2 canvas pixels per CSS pixel the scene looks the same and costs more. */
const MAX_DPR = 2;
const MIN_AUTO_DPR = 0.75;
export const DPR_STEP = 0.25;

export function studioProfile(quality: GraphicsQuality, deviceRatio: number): StudioProfile {
    const full = Math.min(deviceRatio, MAX_DPR);
    switch (quality) {
        case 'high':
            return { minDpr: full, maxDpr: full, shadows: true, antialias: true, contactShadowSize: 512, stars: 5000 };
        case 'low': {
            const dpr = Math.min(deviceRatio, 1);
            return { minDpr: dpr, maxDpr: dpr, shadows: false, antialias: false, contactShadowSize: 256, stars: 1500 };
        }
        case 'auto':
            return { minDpr: Math.min(MIN_AUTO_DPR, full), maxDpr: full, shadows: false, antialias: true, contactShadowSize: 512, stars: 3000 };
    }
}

/** What the WebGL context is made with. */
export interface StudioContext {
    powerPreference: GpuPowerPreference;
    antialias: boolean;
}

export function studioContext({ antialias }: StudioProfile, powerPreference: GpuPowerPreference): StudioContext {
    return { powerPreference, antialias };
}

/** `always`: every frame. `demand`: only when something in the scene changed. */
export type StudioFrameloop = 'always' | 'demand';

export interface StudioLoopState {
    quality: GraphicsQuality;
    /** The transport is running. */
    playing: boolean;
    /** Audio work is on the GPU, or was a moment ago. */
    dspActive: boolean;
    reducedMotion: boolean;
    /** The tab is not visible. */
    hidden: boolean;
}

/**
 * The studio is a second graphics context on the machine that makes the sound,
 * so it stands back for audio on the GPU at every quality, and for a running
 * transport unless the user asked for `high`.
 */
export function studioFrameloop({ quality, playing, dspActive, reducedMotion, hidden }: StudioLoopState): StudioFrameloop {
    if (reducedMotion || hidden || dspActive) return 'demand';
    return playing && quality !== 'high' ? 'demand' : 'always';
}

/** Where `auto` stands. `ceiling` is the highest resolution not yet found too slow. */
export interface AdaptiveDpr {
    dpr: number;
    ceiling: number;
    /** The last change was a step up, so a slowdown now is that step's doing. */
    raised: boolean;
}

/** Start in the middle of the range, rounded up to a step. */
export function startDpr({ minDpr, maxDpr }: StudioProfile): AdaptiveDpr {
    const middle = Math.ceil((minDpr + maxDpr) / 2 / DPR_STEP) * DPR_STEP;
    return { dpr: Math.min(maxDpr, middle), ceiling: maxDpr, raised: false };
}

/** Frames keep up: one step sharper, unless that was already too slow. */
export function raiseDpr(state: AdaptiveDpr): AdaptiveDpr {
    const dpr = Math.min(state.ceiling, state.dpr + DPR_STEP);
    return dpr === state.dpr ? state : { ...state, dpr, raised: true };
}

/**
 * Frames are late: one step coarser. When the step up just before caused it,
 * that resolution is not tried again, so the picture settles instead of
 * going back and forth.
 */
export function lowerDpr(state: AdaptiveDpr, { minDpr }: StudioProfile): AdaptiveDpr {
    const dpr = Math.max(minDpr, state.dpr - DPR_STEP);
    if (dpr === state.dpr) return state;
    return { dpr, ceiling: state.raised ? dpr : state.ceiling, raised: false };
}
