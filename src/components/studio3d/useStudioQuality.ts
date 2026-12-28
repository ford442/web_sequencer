/** The 3D Studio's render settings, from the quality setting, the display, the motion preference and what the audio is doing. */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { transportPlayhead } from '../../sequencer/transportPlayhead';
import { getGraphicsQuality, subscribeGraphicsQuality } from '../../webgpu/graphicsQuality';
import { getStoredGpuPowerPreference, subscribeGpuPowerPreference } from '../../webgpu/powerPreference';
import { subscribeDevicePixelRatio } from '../../webgpu/devicePixelRatio';
import { getPrefersReducedMotion, subscribeReducedMotion } from '../knobMotion';
import { watchDspHold } from './dspHold';
import {
    lowerDpr, raiseDpr, startDpr, studioContext, studioFrameloop, studioProfile,
    type StudioContext, type StudioFrameloop, type StudioProfile,
} from './studioProfile';

function subscribeVisibility(listener: () => void): () => void {
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
}

const subscribePlayhead = (listener: () => void) => transportPlayhead.subscribe(listener);
const isPlaying = (): boolean => transportPlayhead.get().step >= 0;

export interface StudioQuality {
    profile: StudioProfile;
    context: StudioContext;
    dpr: number;
    reducedMotion: boolean;
    /** See {@link studioFrameloop}. */
    frameloop: StudioFrameloop;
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
    // A boolean, so the steps of a running transport do not render the studio again.
    const playing = useSyncExternalStore(subscribePlayhead, isPlaying);
    const [dspActive, setDspActive] = useState(false);
    useEffect(() => watchDspHold(setDspActive), []);

    const profile = useMemo(() => studioProfile(quality, deviceRatio), [quality, deviceRatio]);
    const [adapted, setAdapted] = useState(() => ({ profile, state: startDpr(profile) }));
    // Another setting or display: start again from its own middle.
    if (adapted.profile !== profile) setAdapted({ profile, state: startDpr(profile) });

    const onFast = useCallback(() => setAdapted((a) => ({ ...a, state: raiseDpr(a.state) })), []);
    const onSlow = useCallback(() => setAdapted((a) => ({ ...a, state: lowerDpr(a.state, a.profile) })), []);

    const frameloop = studioFrameloop({ quality, playing, dspActive, reducedMotion, hidden });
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
