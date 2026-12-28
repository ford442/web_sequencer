/**
 * The strips' meters, painted by one animation frame loop for all of them; no
 * React state. The bar is the level at the track's bus, ahead of the strip,
 * from the analysers the engine already has (Synth A, Synth B and Sampler). The
 * lamp is the track's note trigger, which every sequencer track has: it is what
 * shows the drums, Bass 2 and the 303 voices, whose audio no analyser taps.
 */

import { useCallback, useEffect, useRef } from 'react';
import { mixTargetOf } from '../../audio/mixer/mixParams';
import { computeRms } from '../../hooks/useLevelMeter';
import { expressionLedStore } from '../../stores/expressionLedStore';
import type { TrackAnalysers } from '../../types';
import type { MixTrackKey } from '../../types/song';
import { canvasPixelRatio } from '../../webgpu/devicePixelRatio';

const FLOOR_DB = -60;
/** Of full height, per frame. */
const FALL = 0.02;
const LAMP_PX = 8;

export function levelHeight(rms: number): number {
    if (rms <= 0) return 0;
    return Math.min(1, Math.max(0, 1 - (20 * Math.log10(rms)) / FLOOR_DB));
}

function paint(canvas: HTMLCanvasElement, height: number, hasLevel: boolean, lamp: number, color: string): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const ratio = canvasPixelRatio();
    const w = Math.round(canvas.clientWidth * ratio);
    const h = Math.round(canvas.clientHeight * ratio);
    if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
    }
    ctx.clearRect(0, 0, w, h);
    const lampH = LAMP_PX * ratio;
    ctx.fillStyle = '#1a2026';
    ctx.fillRect(0, 0, w, lampH);
    ctx.globalAlpha = lamp;
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, w, lampH);
    ctx.globalAlpha = 1;
    if (!hasLevel) return;
    const top = lampH + 2 * ratio;
    ctx.fillStyle = '#1a2026';
    ctx.fillRect(0, top, w, h - top);
    ctx.fillStyle = height > 0.9 ? '#fbbf24' : '#34d399';
    ctx.fillRect(0, h - (h - top) * height, w, (h - top) * height);
}

/** Returns the ref callback for a channel's canvas. */
export function useMixMeters(analysers: TrackAnalysers | undefined): (track: MixTrackKey, canvas: HTMLCanvasElement | null) => void {
    const canvases = useRef(new Map<MixTrackKey, HTMLCanvasElement>());

    useEffect(() => {
        const last = new Map<MixTrackKey, number>();
        let samples = new Float32Array(0);
        let raf = 0;
        const frame = () => {
            expressionLedStore.tick();
            for (const [track, canvas] of canvases.current) {
                const target = mixTargetOf(track);
                if (!target) continue;
                const analyser = analysers?.[target];
                let height = 0;
                if (analyser) {
                    if (samples.length !== analyser.fftSize) samples = new Float32Array(analyser.fftSize);
                    analyser.getFloatTimeDomainData(samples);
                    height = Math.max(levelHeight(computeRms(samples)), (last.get(track) ?? 0) - FALL);
                    last.set(track, height);
                }
                const channel = expressionLedStore.getChannel(target);
                paint(canvas, height, !!analyser, channel?.envelope ?? 0, channel?.noteColor ?? '#000');
            }
            raf = requestAnimationFrame(frame);
        };
        raf = requestAnimationFrame(frame);
        return () => cancelAnimationFrame(raf);
    }, [analysers]);

    return useCallback((track, canvas) => {
        if (canvas) canvases.current.set(track, canvas);
        else canvases.current.delete(track);
    }, []);
}
