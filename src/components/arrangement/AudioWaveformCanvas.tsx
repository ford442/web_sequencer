/**
 * The audio lanes' waveforms (#1629 P2): one canvas behind the clip blocks,
 * as wide as the lanes in view and as tall as all audio lanes (take lanes too), drawn with the
 * piano roll's quad renderers (WebGPU, Canvas2D fallback).
 *
 * The canvases sit in a `position: sticky` box, so they stay over the visible part of
 * the lanes while the timeline scrolls under it, and the scene is drawn for the
 * scroll offset. A canvas the width of the whole song would not fit a GPU
 * texture at any real song length.
 *
 * `WaveformPainter` (`waveformPainter.ts`) holds what is drawn outside React.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { MediaRef } from '@/types/song';
import type { StepClock } from '@/audio/audioTracks/clipTiming';
import { peakCache } from '@/audio/media/peakCache';
import { useQuadCanvas } from '../piano-roll/render/useQuadCanvas';
import { WaveformPainter } from './waveformPainter';
import type { WaveClip } from './waveformScene';

export interface AudioWaveformCanvasProps {
    /** The timeline's scroll container. */
    scrollRef: RefObject<HTMLDivElement | null>;
    /** Content y of the first audio lane. */
    top: number;
    /** Width of the sticky lane headers: lane x 0 sits here. */
    headerWidth: number;
    laneWidth: number;
    rowHeight: number;
    /** What each row shows, top to bottom: a track's id, or a take lane's key. */
    rows: readonly string[];
    clips: readonly WaveClip[];
    media: Readonly<Record<string, MediaRef>>;
    pxPerStep: number;
    clock: StepClock;
    selectedId: string | null;
}

/** Matches the clip blocks' `top-[3px] bottom-[3px]` inside a row with a 1 px bottom border. */
const INSET_TOP = 3;
const INSET_BOTTOM = 4;

export const AudioWaveformCanvas = memo(function AudioWaveformCanvas({
    scrollRef, top, headerWidth, laneWidth, rowHeight, rows, clips, media, pxPerStep, clock, selectedId,
}: AudioWaveformCanvasProps) {
    const gpuRef = useRef<HTMLCanvasElement>(null);
    const cpuRef = useRef<HTMLCanvasElement>(null);
    const painter = useMemo(() => new WaveformPainter(), []);
    const backend = useQuadCanvas(painter, gpuRef, cpuRef, {
        degradationId: 'webgpu-arrangement-waveforms',
        fallbackMessage: 'Arrangement waveforms using Canvas2D fallback',
        transparent: true,
    });
    const [viewport, setViewport] = useState(0);
    const height = rows.length * rowHeight;
    const width = Math.max(0, Math.min(laneWidth, viewport - headerWidth));

    useLayoutEffect(() => {
        const el = scrollRef.current;
        if (!el) return;
        const measure = () => setViewport(el.clientWidth);
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, [scrollRef]);

    useEffect(() => {
        const el = scrollRef.current;
        if (!el) return;
        const onScroll = () => painter.setView(width, height, el.scrollLeft);
        onScroll();
        el.addEventListener('scroll', onScroll, { passive: true });
        return () => el.removeEventListener('scroll', onScroll);
    }, [height, painter, scrollRef, width]);

    useEffect(() => {
        painter.setInput({
            pxPerStep,
            rowHeight,
            insetTop: INSET_TOP,
            insetBottom: INSET_BOTTOM,
            rows,
            clips,
            media,
            clock,
            selectedId,
        });
    }, [clips, clock, media, painter, pxPerStep, rowHeight, rows, selectedId]);

    useEffect(() => {
        peakCache.request(new Set(clips.filter((c) => media[c.mediaId]).map((c) => c.mediaId)));
    }, [clips, media]);

    const drawnBy = (on: boolean) => ({ width, height, visibility: on ? 'visible' : 'hidden' }) as const;
    return (
        <div
            aria-hidden="true"
            data-testid="arrangement-waveforms"
            data-backend={backend}
            className="absolute pointer-events-none"
            style={{ top, left: headerWidth, width: laneWidth, height }}
        >
            <div className="sticky" style={{ left: headerWidth, width, height }}>
                <canvas ref={gpuRef} className="absolute inset-0" style={drawnBy(backend === 'webgpu')} />
                <canvas ref={cpuRef} className="absolute inset-0" style={drawnBy(backend !== 'webgpu')} />
            </div>
        </div>
    );
});
