/** The 3D Studio's render settings, from the quality setting, the display and the motion preference. */
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { getGraphicsQuality, subscribeGraphicsQuality } from '../../webgpu/graphicsQuality';
import { getStoredGpuPowerPreference, subscribeGpuPowerPreference } from '../../webgpu/powerPreference';
import { subscribeDevicePixelRatio } from '../../webgpu/devicePixelRatio';
import { getPrefersReducedMotion, subscribeReducedMotion } from '../knobMotion';
import { lowerDpr, raiseDpr, startDpr, studioContext, studioProfile, type StudioContext, type StudioProfile } from './studioProfile';

function subscribeVisibility(listener: () => void): () => void {
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
}

export interface StudioQuality {
    profile: StudioProfile;
    context: StudioContext;
    dpr: number;
    reducedMotion: boolean;
    /** Every frame, or only when something changed: with reduced motion, and in a hidden tab. */
    frameloop: 'always' | 'demand';
    /** `auto` is measuring: report how the frame rate holds up. */
    adaptive: boolean;
    onFast: () => void;
    onSlow: () => void;
}

export function useStudioQuality(): StudioQuality {
    const quality = useSyncExternalStore(subscribeGraphicsQuality, getGraphicsQuality);
    const powerPreference = useSyncExternalStore(subscribeGpuPowerPreference, getStoredGpuPowerPreference);
    const deviceRatio = useSyncExternalStore(subscribeDevicePixelRatio, () => window.devicePixelRatio || 1);
    const reducedMotion = useSyncExternalStore(subscribeReducedMotion, getPrefersReducedMotion);
    const hidden = useSyncExternalStore(subscribeVisibility, () => document.hidden);

    const profile = useMemo(() => studioProfile(quality, deviceRatio), [quality, deviceRatio]);
    const [adapted, setAdapted] = useState(() => ({ profile, state: startDpr(profile) }));
    // Another setting or display: start again from its own middle.
    if (adapted.profile !== profile) setAdapted({ profile, state: startDpr(profile) });

    const onFast = useCallback(() => setAdapted((a) => ({ ...a, state: raiseDpr(a.state) })), []);
    const onSlow = useCallback(() => setAdapted((a) => ({ ...a, state: lowerDpr(a.state, a.profile) })), []);

    const frameloop = reducedMotion || hidden ? 'demand' : 'always';
    return {
        profile,
        context: studioContext(profile, powerPreference),
        dpr: adapted.state.dpr,
        reducedMotion,
        frameloop,
        adaptive: frameloop === 'always' && profile.minDpr < profile.maxDpr,
        onFast,
        onSlow,
    };
}
