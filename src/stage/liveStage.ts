/// <reference types="@webgpu/types" />
/**
 * The live frame loop. It reads the transport's clock and draws; it never
 * feeds anything back. When the machine is short of time it is STAGE that goes
 * without: a frame is skipped while audio work is on the GPU, while the last
 * frame is still being drawn, or when frames have been costing the main thread
 * more than a fifth of its time.
 */
import type { AppState } from '@/contexts/AppStateContext';
import { lowerDpr, raiseDpr, startDpr, studioProfile, type AdaptiveDpr } from '@/components/studio3d/studioProfile';
import { readOutputClock } from '@/midi/clock/outputClock';
import { transportPlayhead } from '@/sequencer/transportPlayhead';
import { transportMixStore } from '@/stores/transportMixStore';
import { swingPercentToClock } from '@/utils/musicTheory';
import type { ConfiguredCanvas } from '@/webgpu/configureCanvas';
import { gpuDspActive } from '@/webgpu/gpuDspGate';
import { startGpuCanvasSession } from '@/webgpu/gpuCanvasSession';
import { getGraphicsQuality, subscribeGraphicsQuality } from '@/webgpu/graphicsQuality';
import { createStage2dRenderer, type Stage2dRenderer } from './canvas2d';
import { glyphSetFor } from './gpu/glyphAtlas';
import { createStageRenderer, type StageRenderer } from './gpu/stageRenderer';
import { stageTime } from './liveClock';
import type { StageRenderOptions } from './gpu/stageRenderer';
import type { StageTimeline } from './timeline';

/** Before the first beat: the scene stands ready, and nothing has been hit. */
const IDLE_TIME = -1;
/** After a frame of c ms, the main thread gets this many times c for the rest of the app. */
const REST_FACTOR = 4;
const LOW_QUALITY_FRAME_MS = 1000 / 31;
/** GPU time per frame above which `auto` gets coarser, and below which it may get sharper. */
const SLOW_GPU_MS = 9;
const FAST_GPU_MS = 3;
const FRAMES_PER_VERDICT = 45;
/** Audio on the GPU this long without a pause: draw without it instead of standing still. */
const DSP_PATIENCE_MS = 1000;

export type StageStatus = { kind: 'gpu' } | { kind: 'simple'; reason: string } | { kind: 'gpu-audio' };

export interface LiveStageOptions {
  /** The window the canvases are in: its frames, its pixel ratio. */
  view: Window;
  gpuCanvas: HTMLCanvasElement;
  flatCanvas: HTMLCanvasElement;
  timeline: () => StageTimeline;
  look: () => Pick<StageRenderOptions, 'scene' | 'calm' | 'flashes'>;
  audioEngine: () => AppState['audioEngine'];
  onStatus: (status: StageStatus) => void;
}

export interface LiveStage {
  /** The timeline or the look changed: draw even when nothing plays. */
  refresh(): void;
  stop(): void;
}

export function startLiveStage(o: LiveStageOptions): LiveStage {
  let raf = 0;
  let stopped = false;
  let dirty = true;
  let inFlight = false;
  let restUntil = 0;
  let dspSince: number | null = null;
  let status: StageStatus['kind'] | null = null;
  let gpu: { device: GPUDevice; surface: ConfiguredCanvas; renderer: StageRenderer } | null = null;
  let gpuGap: string | null = null;
  let endSession: (() => void) | null = null;
  let flat: { renderer: Stage2dRenderer; chars: string } | null = null;
  let chars = '';
  let dpr: AdaptiveDpr;
  const verdict = { frames: 0, ms: 0 };

  const profile = (): ReturnType<typeof studioProfile> => studioProfile(getGraphicsQuality(), o.view.devicePixelRatio || 1);
  dpr = startDpr(profile());

  const setStatus = (next: StageStatus): void => {
    o.gpuCanvas.style.visibility = next.kind === 'gpu' ? 'visible' : 'hidden';
    o.flatCanvas.style.visibility = next.kind === 'gpu' ? 'hidden' : 'visible';
    if (status === next.kind) return;
    status = next.kind;
    o.onStatus(next);
  };

  const request = (): void => {
    if (!raf && !stopped) raf = o.view.requestAnimationFrame(frame);
  };
  const refresh = (): void => {
    dirty = true;
    request();
  };

  /** The letters are part of the renderer: a lyric with new characters needs a new one. */
  const openSession = (tl: StageTimeline): void => {
    const glyphs = glyphSetFor(tl);
    if (endSession && glyphs.chars === chars) return;
    chars = glyphs.chars;
    endSession?.();
    endSession = startGpuCanvasSession(o.gpuCanvas, {
      alphaMode: 'opaque',
      async create(device, surface) {
        const renderer = await createStageRenderer(device, surface.format, glyphs);
        return {
          start() {
            gpu = { device, surface, renderer };
            gpuGap = null;
            inFlight = false;
            refresh();
          },
          dispose() {
            if (gpu?.renderer === renderer) gpu = null;
            renderer.dispose();
          },
        };
      },
      onUnavailable(reason) {
        gpuGap = reason;
        refresh();
      },
    });
  };

  const fit = (canvas: HTMLCanvasElement, ratio: number): boolean => {
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (canvas.width === width && canvas.height === height) return false;
    canvas.width = width;
    canvas.height = height;
    return true;
  };

  /** Song time being heard now, or null while stopped. */
  const now = (tl: StageTimeline, ms: number): number | null => {
    const { step, run, stepSeconds } = transportPlayhead.get();
    const context = o.audioEngine()?.context;
    if (step < 0 || !run || !context) return null;
    const swing = swingPercentToClock(transportMixStore.meterRef.current.swing);
    return stageTime(run, readOutputClock(context, ms).audioTimeAt(ms), stepSeconds, swing, tl);
  };

  const adapt = (ms: number): void => {
    verdict.frames++;
    verdict.ms += ms;
    if (verdict.frames < FRAMES_PER_VERDICT) return;
    const mean = verdict.ms / verdict.frames;
    verdict.frames = 0;
    verdict.ms = 0;
    if (mean > SLOW_GPU_MS) dpr = lowerDpr(dpr, profile());
    else if (mean < FAST_GPU_MS) dpr = raiseDpr(dpr);
  };

  function frame(): void {
    raf = 0;
    if (stopped) return;
    const start = performance.now();
    const tl = o.timeline();
    const time = now(tl, start);
    if (time !== null) request();
    else if (!dirty) return;
    // Dropped frames, not delayed ones: nothing waits here, the next frame asks again.
    const dsp = gpuDspActive(start);
    dspSince = dsp ? dspSince ?? start : null;
    const withoutGpu = gpuGap !== null || (dspSince !== null && start - dspSince > DSP_PATIENCE_MS);
    if (start < restUntil || (!withoutGpu && (dsp || inFlight || !gpu))) {
      if (gpu || withoutGpu) request();
      return;
    }
    dirty = false;
    const look = o.look();
    if (withoutGpu) {
      setStatus(gpuGap !== null ? { kind: 'simple', reason: gpuGap } : { kind: 'gpu-audio' });
      if (flat?.chars !== chars) {
        const context = o.flatCanvas.getContext('2d');
        flat = context && { renderer: createStage2dRenderer(context, glyphSetFor(tl)), chars };
      }
      fit(o.flatCanvas, 1);
      flat?.renderer.render(tl, time ?? IDLE_TIME, look);
    } else if (gpu) {
      setStatus({ kind: 'gpu' });
      const { device, surface, renderer } = gpu;
      const { minDpr, maxDpr } = profile();
      if (fit(o.gpuCanvas, Math.min(maxDpr, Math.max(minDpr, dpr.dpr)))) {
        surface.context.configure({ device, format: surface.format, alphaMode: 'opaque' });
      }
      renderer.render(tl, time ?? IDLE_TIME, surface.context.getCurrentTexture(), { ...look, live: true });
      inFlight = true;
      const sent = performance.now();
      const done = (): void => {
        if (gpu?.device !== device) return;
        inFlight = false;
        if (getGraphicsQuality() === 'auto') adapt(performance.now() - sent);
      };
      device.queue.onSubmittedWorkDone().then(done, done);
    }
    const end = performance.now();
    restUntil = Math.max(end + (end - start) * REST_FACTOR, getGraphicsQuality() === 'low' ? start + LOW_QUALITY_FRAME_MS : 0);
  }

  const timelineChanged = (): void => {
    openSession(o.timeline());
    refresh();
  };
  const unsubscribe = [
    // Stopping publishes once more, which draws the idle picture.
    transportPlayhead.subscribe(refresh),
    subscribeGraphicsQuality(() => {
      dpr = startDpr(profile());
      refresh();
    }),
  ];
  o.view.addEventListener('resize', refresh);
  timelineChanged();

  return {
    refresh: timelineChanged,
    stop() {
      stopped = true;
      o.view.cancelAnimationFrame(raf);
      o.view.removeEventListener('resize', refresh);
      for (const off of unsubscribe) off();
      endSession?.();
    },
  };
}
