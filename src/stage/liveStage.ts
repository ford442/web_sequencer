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
import { probeWebGPU } from '@/engines/backends/webgpuProbe';
import { transportPlayhead } from '@/sequencer/transportPlayhead';
import { transportMixStore } from '@/stores/transportMixStore';
import { swingPercentToClock } from '@/utils/musicTheory';
import { reconfigureCanvas, type ConfiguredCanvas } from '@/webgpu/configureCanvas';
import { gpuDspActive } from '@/webgpu/gpuDspGate';
import { startGpuCanvasSession } from '@/webgpu/gpuCanvasSession';
import { getGraphicsQuality, subscribeGraphicsQuality } from '@/webgpu/graphicsQuality';
import { createStage2dRenderer, type Stage2dRenderer } from './canvas2d';
import { createFlashGuard } from './flashLimit';
import { glyphSetFor } from './gpu/glyphAtlas';
import { createStageRenderer, type StageRenderer } from './gpu/stageRenderer';
import { stageTime } from './liveClock';
import type { StageRenderOptions } from './gpu/stageRenderer';
import { FAST_GPU_MS, SLOW_GPU_MS, judgeMsaa, stageCanvasConfig, wantsHdr, type MsaaState, type StageOutput } from './stageOutput';
import { lastAt, type StageTimeline } from './timeline';

/** Before the first beat: the scene stands ready, and nothing has been hit. */
const IDLE_TIME = -1;
/** After a frame of c ms, the main thread gets this many times c for the rest of the app. */
const REST_FACTOR = 4;
const LOW_QUALITY_FRAME_MS = 1000 / 31;
const FRAMES_PER_VERDICT = 45;
/** A slow GPU is judged sooner: after this much drawing, whatever the count. */
const MS_PER_VERDICT = 600;
/**
 * A frame past this leaves the rest of the page waiting. After a few of them in
 * a row at the coarsest picture STAGE gives the GPU up: such an adapter is
 * mostly the CPU in disguise, and that belongs to the audio.
 */
const HOPELESS_GPU_MS = 80;
const HOPELESS_FRAMES = 5;
const TOO_SLOW = 'this GPU is too slow for the full picture (graphics quality High uses it anyway)';
/** WebGPU drawn by the CPU, which the audio engines need: not even tried. */
const SOFTWARE_ADAPTER = /swiftshader|llvmpipe|lavapipe|basic render/i;
/** The page gets as long as a slow frame took before the next one. */
const SHARE_ABOVE_MS = 33;
/** The 2D picture is painted by the main thread: small to begin with, and smaller if a frame costs more than this. */
const FLAT_WIDTH = 960;
const FLAT_FRAME_MS = 8;
const FLAT_MIN_SCALE = 0.4;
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

interface LiveGpu {
  device: GPUDevice;
  surface: ConfiguredCanvas;
  /** The canvas format outside HDR, which the renderer was made for. */
  format: GPUTextureFormat;
  renderer: StageRenderer;
  /** Parts of the output asked for so far. A refused one is not asked for again on this device. */
  parts: Partial<Record<keyof StageOutput, 'compiling' | 'ready' | 'refused'>>;
}

export function startLiveStage(o: LiveStageOptions): LiveStage {
  let raf = 0;
  let stopped = false;
  let dirty = true;
  let inFlight = false;
  let restUntil = 0;
  let dspSince: number | null = null;
  let status: StageStatus['kind'] | null = null;
  let gpu: LiveGpu | null = null;
  let gpuGap: string | null = null;
  let hopeless = 0;
  let endSession: (() => void) | null = null;
  let flat: { renderer: Stage2dRenderer; tl: StageTimeline } | null = null;
  let flatScale = 1;
  let flatCost = 0;
  let chars = '';
  let dpr: AdaptiveDpr;
  let msaa: MsaaState = 'untried';
  const verdict = { frames: 0, ms: 0 };
  const mayFlash = createFlashGuard();
  /** Of the window STAGE is in: it changes when that is dragged to another screen. */
  const hdrDisplay = o.view.matchMedia?.('(dynamic-range: high)');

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
    if (hopeless >= HOPELESS_FRAMES) return;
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
            gpu = { device, surface, format: surface.format, renderer, parts: {} };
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
        gpuGap = reason === TOO_SLOW ? reason : `this browser gives no WebGPU (${reason})`;
        refresh();
      },
      async probe() {
        const found = await probeWebGPU();
        const software = SOFTWARE_ADAPTER.test(Object.values(found.adapter ?? {}).join(' '));
        return software && getGraphicsQuality() !== 'high' ? { ...found, ok: false, device: null, reason: TOO_SLOW } : found;
      },
    });
  };

  const giveGpuUp = (): void => {
    gpuGap = TOO_SLOW;
    endSession?.();
    endSession = null;
    refresh();
  };

  const fit = (canvas: HTMLCanvasElement, ratio: number): boolean => {
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (canvas.width === width && canvas.height === height) return false;
    canvas.width = width;
    canvas.height = height;
    return true;
  };

  /** Whether this part of the output can be used. The first question has it compiled; until then STAGE goes without. */
  const ready = ({ renderer, parts }: LiveGpu, part: keyof StageOutput): boolean => {
    if (parts[part] === undefined) {
      parts[part] = 'compiling';
      renderer.prepare(part).then(() => {
        parts[part] = 'ready';
        refresh();
      }, () => {
        parts[part] = 'refused';
      });
    }
    return parts[part] === 'ready';
  };

  /** Give the canvas HDR, or SDR back. It is empty after a change, and drawn in the same task. */
  const setHdr = (g: LiveGpu, wanted: boolean): boolean => {
    const { surface, format, parts } = g;
    const hdr = wanted && ready(g, 'hdr');
    if (hdr === (surface.toneMapping === 'extended')) return hdr;
    if (hdr) {
      try {
        reconfigureCanvas(surface, stageCanvasConfig(true, format));
      } catch {
        /* no such canvas here: toneMapping has stayed `standard` */
      }
      if (surface.toneMapping === 'extended') return true;
      parts.hdr = 'refused';
    }
    reconfigureCanvas(surface, stageCanvasConfig(false, format));
    return false;
  };

  /** Another size or quality costs something else: judge from the start. */
  const judgeAgain = (): void => {
    msaa = 'untried';
    verdict.frames = 0;
    verdict.ms = 0;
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
    const quality = getGraphicsQuality();
    if (ms > SHARE_ABOVE_MS) restUntil = Math.max(restUntil, performance.now() + ms);
    const coarsest = quality === 'low' || (quality === 'auto' && dpr.dpr <= profile().minDpr);
    hopeless = coarsest && ms > HOPELESS_GPU_MS ? hopeless + 1 : 0;
    if (hopeless >= HOPELESS_FRAMES) return giveGpuUp();
    if (quality === 'low') return;
    verdict.frames++;
    verdict.ms += ms;
    if (verdict.frames < FRAMES_PER_VERDICT && verdict.ms < MS_PER_VERDICT) return;
    const mean = verdict.ms / verdict.frames;
    verdict.frames = 0;
    verdict.ms = 0;
    msaa = judgeMsaa(msaa, quality, mean);
    if (quality === 'high') return;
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
    const allowed = mayFlash(tl.flashes[lastAt(tl.flashes, time ?? IDLE_TIME)], time ?? IDLE_TIME, start);
    const chosen = o.look();
    const look = { ...chosen, flashes: chosen.flashes && allowed };
    if (withoutGpu) {
      setStatus(gpuGap !== null ? { kind: 'simple', reason: gpuGap } : { kind: 'gpu-audio' });
      if (flat?.tl !== tl) {
        // Painted on the CPU on purpose: a slow GPU would take the frames in and fall behind unseen.
        const context = o.flatCanvas.getContext('2d', { willReadFrequently: true });
        flat = context && { renderer: createStage2dRenderer(context, glyphSetFor(tl)), tl };
      }
      fit(o.flatCanvas, Math.min(1, FLAT_WIDTH / Math.max(1, o.flatCanvas.clientWidth)) * flatScale);
      flat?.renderer.render(tl, time ?? IDLE_TIME, look);
      flatCost += (performance.now() - start - flatCost) * 0.1;
      if (flatCost > FLAT_FRAME_MS && flatScale > FLAT_MIN_SCALE) {
        flatScale *= 0.8;
        flatCost = 0;
      }
    } else if (gpu) {
      setStatus({ kind: 'gpu' });
      const live = gpu;
      const { device, surface, renderer } = live;
      const { minDpr, maxDpr } = profile();
      if (fit(o.gpuCanvas, Math.min(maxDpr, Math.max(minDpr, dpr.dpr)))) {
        reconfigureCanvas(surface);
        judgeAgain();
      }
      const output: StageOutput = {
        hdr: setHdr(live, wantsHdr(hdrDisplay?.matches ?? false, getGraphicsQuality(), look.calm)),
        msaa: msaa === 'on' && ready(live, 'msaa'),
      };
      renderer.render(tl, time ?? IDLE_TIME, surface.context.getCurrentTexture(), { ...look, live: true }, output);
      inFlight = true;
      const sent = performance.now();
      const done = (): void => {
        if (gpu?.device !== device) return;
        inFlight = false;
        adapt(performance.now() - sent);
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
      hopeless = 0;
      judgeAgain();
      if (gpuGap === TOO_SLOW) {
        // Another choice, another chance.
        gpuGap = null;
        endSession?.();
        endSession = null;
      }
      timelineChanged();
    }),
  ];
  o.view.addEventListener('resize', refresh);
  hdrDisplay?.addEventListener('change', refresh);
  timelineChanged();

  return {
    refresh: timelineChanged,
    stop() {
      stopped = true;
      o.view.cancelAnimationFrame(raf);
      o.view.removeEventListener('resize', refresh);
      hdrDisplay?.removeEventListener('change', refresh);
      for (const off of unsubscribe) off();
      endSession?.();
    },
  };
}
