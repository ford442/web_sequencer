/// <reference types="@webgpu/types" />
/**
 * Song → MP4, frame by frame. Frame `i` is the scene at `(i + ½) / fps` on the
 * same timeline live STAGE uses, and the sound is the offline master rendered
 * from the same input, so the two share one time axis whatever the speed.
 */
import { loadStemExport } from '@/utils/loadStemExport';
import { keepAwakeWhile } from '@/utils/screenWakeLock';
import type { StemExportInput } from '@/utils/stemExportTypes';
import { probeWebGPU } from '@/engines/backends/webgpuProbe';
import { gpuDspActive } from '@/webgpu/gpuDspGate';
import { createStage2dRenderer } from '../canvas2d';
import { glyphSetFor, stageFontReady } from '../gpu/glyphAtlas';
import { GpuResourceScope } from '../gpu/resourceScope';
import { createStageRenderer } from '../gpu/stageRenderer';
import type { StageSceneId } from '../scenes';
import { stageSongOf } from '../stageSong';
import { buildStageTimeline, secondsAt, type StageTimeline } from '../timeline';
import { chooseAudioCodec, chooseVideoCodec, EXPORT_SAMPLE_RATE, videoExportGap } from './codecs';
import { bytesOf, encodeAudio, measureAudioDelay } from './encodeAudio';
import { masterDelay } from './masterDelay';
import { Mp4Writer } from './mp4';

export interface VideoExportOptions {
  scene: StageSceneId;
  width: number;
  height: number;
  fps: 30 | 60;
  /** Bars of the song, as its ruler counts them, first included and last excluded. Whole song when absent. */
  bars?: readonly [from: number, to: number];
  calm: boolean;
  flashes: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: number, label: string) => void;
}

export interface VideoExportResult {
  blob: Blob;
  frames: number;
  seconds: number;
  video: string;
  /** Null when the browser encodes no sound an MP4 can hold: the clip is silent. */
  audio: string | null;
  renderer: 'webgpu' | 'canvas2d';
}

/** Share of the progress bar the sound takes. */
const AUDIO_SHARE = 0.25;
const KEYFRAME_SECONDS = 2;
const MAX_QUEUED_FRAMES = 4;
/** A cut in the middle of the song starts and ends without a click. */
const CUT_FADE_SECONDS = 0.004;
const PRIMARIES: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 };
const TRANSFER: Record<string, number> = { bt709: 1, smpte170m: 6, 'iec61966-2-1': 13 };
const MATRIX: Record<string, number> = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, 'bt2020-ncl': 9 };

/** Give the audio clock, the UI and Cancel a turn; unlike a timer it is not throttled in the background. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Longest the page may go without a frame of its own (the progress bar, Cancel) while it is on screen. */
const UI_FRAME_MS = 100;

/** Waits for the page's next frame, but only when it has not had one for a while: a fast GPU is never held to the display's rate. */
function createUiTurns(): { turn(): Promise<void>; stop(): void } {
  let seen = performance.now();
  let waiting: (() => void) | null = null;
  const tick = (): void => {
    seen = performance.now();
    waiting?.();
    waiting = null;
    raf = requestAnimationFrame(tick);
  };
  let raf = requestAnimationFrame(tick);
  return {
    async turn() {
      if (document.hidden || performance.now() - seen < UI_FRAME_MS) return nextTask();
      await Promise.race([new Promise<void>((resolve) => { waiting = resolve; }), pause(5 * UI_FRAME_MS)]);
    },
    stop: () => cancelAnimationFrame(raf),
  };
}

interface FramePainter {
  kind: VideoExportResult['renderer'];
  /** Draw the frame of song time `time`. One at a time: a longer queue would leave the page waiting behind it. */
  paint(time: number, init: VideoFrameInit): Promise<VideoFrame>;
  dispose(): void;
}

async function createPainter(tl: StageTimeline, o: VideoExportOptions): Promise<FramePainter> {
  await stageFontReady();
  const glyphs = glyphSetFor(tl);
  const { width, height } = o;
  const { device } = await probeWebGPU();
  if (device) {
    // Frames are read back here instead of through a canvas: that is asynchronous everywhere, where
    // `new VideoFrame(webgpuCanvas)` stalls the GPU process for over a second on a software adapter.
    const scope = new GpuResourceScope(device);
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const target = scope.texture(width, height, 'rgba8unorm', GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC);
    const read = scope.buffer(bytesPerRow * height, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    let lost = false;
    void device.lost.then(() => {
      lost = true;
    });
    const renderer = await createStageRenderer(device, 'rgba8unorm', glyphs).catch((error: unknown) => {
      scope.close();
      throw error;
    });
    return {
      kind: 'webgpu',
      async paint(time, init) {
        // The export shares the GPU with the audio engines and always goes second.
        while (gpuDspActive()) {
          o.signal?.throwIfAborted();
          await pause(50);
        }
        if (lost) throw new Error('The GPU was reset during the export. Try again.');
        renderer.render(tl, time, target, o);
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow }, [width, height]);
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const frame = new VideoFrame(read.getMappedRange(), {
          ...init, timestamp: init.timestamp ?? 0, format: 'RGBX', codedWidth: width, codedHeight: height, layout: [{ offset: 0, stride: bytesPerRow }],
        });
        read.unmap();
        return frame;
      },
      dispose() {
        renderer.dispose();
        scope.close();
      },
    };
  }
  const canvas = new OffscreenCanvas(width, height);
  const flat = canvas.getContext('2d', { willReadFrequently: true });
  if (!flat) throw new Error('This browser can draw neither with WebGPU nor on a 2D canvas off screen.');
  const renderer = createStage2dRenderer(flat, glyphs);
  return {
    kind: 'canvas2d',
    paint(time, init) {
      renderer.render(tl, time, o);
      return Promise.resolve(new VideoFrame(canvas, init));
    },
    dispose: () => undefined,
  };
}

/** The offline master between two song times, 48 kHz. */
async function renderSound(input: StemExportInput, from: number, to: number, whole: boolean, o: VideoExportOptions): Promise<Float32Array[]> {
  const { renderStemFiles } = await loadStemExport();
  let master: AudioBuffer | null = null;
  let delay = 0;
  await renderStemFiles(input, {
    useSongMode: true, sampleRate: EXPORT_SAMPLE_RATE, masterChain: 'live-patch', signal: o.signal,
    onMaster: (buffer, drySum) => {
      master = buffer;
      delay = masterDelay(drySum.getChannelData(0), buffer.getChannelData(0));
    },
    onProgress: (done, label) => o.onProgress?.(done * AUDIO_SHARE, label),
  });
  const buffer = master as AudioBuffer | null;
  if (!buffer) throw new Error('The sound track could not be rendered.');
  const first = Math.round(from * EXPORT_SAMPLE_RATE) + delay;
  const length = Math.round((to - from) * EXPORT_SAMPLE_RATE);
  return Array.from({ length: buffer.numberOfChannels }, (_, channel) => {
    const out = new Float32Array(length);
    out.set(buffer.getChannelData(channel).subarray(first, first + length));
    const fade = Math.round(CUT_FADE_SECONDS * EXPORT_SAMPLE_RATE);
    for (let i = 0; !whole && i < fade; i++) {
      if (from > 0) out[i] *= i / fade;
      out[length - 1 - i] *= i / fade;
    }
    return out;
  });
}

/** Export the arrangement of `input` (for a pattern, `patternAsSong` it first). */
export function exportVideo(input: StemExportInput, o: VideoExportOptions): Promise<VideoExportResult> {
  return keepAwakeWhile(() => encodeVideo(input, o));
}

async function encodeVideo(input: StemExportInput, o: VideoExportOptions): Promise<VideoExportResult> {
  const gap = videoExportGap();
  if (gap) throw new Error(gap);
  const videoChoice = await chooseVideoCodec(o.width, o.height, o.fps);
  if (!videoChoice) throw new Error(`This browser encodes neither H.264 nor VP9 at ${o.width}×${o.height}, ${o.fps} fps.`);
  const audioChoice = await chooseAudioCodec();

  const tl = buildStageTimeline(stageSongOf(input));
  const barAt = (bar: number) => Math.min(secondsAt(tl, tl.map.barStartStep(bar)), tl.duration);
  const from = o.bars ? barAt(o.bars[0]) : 0;
  const to = o.bars ? barAt(o.bars[1]) : tl.duration;
  const seconds = to - from;
  const frames = Math.round(seconds * o.fps);
  if (frames < 1) throw new Error('The chosen range is empty.');

  const sound = audioChoice ? await renderSound(input, from, to, from === 0 && to === tl.duration, o) : null;
  o.onProgress?.(AUDIO_SHARE, 'Encoding the sound…');
  const encoded = audioChoice && sound ? await encodeAudio(audioChoice, sound, o.signal) : null;
  const delay = audioChoice && encoded ? await measureAudioDelay(audioChoice, encoded) : 0;

  let writer: Mp4Writer | null = null;
  let failure: Error | null = null;
  let packet = 0;
  let soundUpTo = 0;
  const { config } = videoChoice;
  const open = (decoder: VideoDecoderConfig | undefined): Mp4Writer => {
    const color = decoder?.colorSpace;
    const [, profile, level] = config.codec.split('.').map(Number);
    return new Mp4Writer({
      codec: config.codec.startsWith('avc1') ? 'avc1' : 'vp09',
      width: o.width, height: o.height, fps: o.fps,
      description: decoder?.description ? bytesOf(decoder.description) : undefined,
      profile, level,
      color: [PRIMARIES[color?.primaries ?? ''] ?? 1, TRANSFER[color?.transfer ?? ''] ?? 1, MATRIX[color?.matrix ?? ''] ?? 1],
      fullRange: color?.fullRange ?? false,
    }, audioChoice && encoded ? {
      codec: audioChoice.codec, sampleRate: EXPORT_SAMPLE_RATE, channels: 2, description: encoded.description,
      delay, length: Math.round(seconds * EXPORT_SAMPLE_RATE),
    } : null);
  };
  /** Sound goes in half a second ahead of the picture, so a player never has to seek for it. */
  const addSound = (until: number): void => {
    while (encoded && packet < encoded.packets.length && soundUpTo < until) {
      const { data, duration } = encoded.packets[packet++];
      writer?.addAudio(data, duration);
      soundUpTo += duration / EXPORT_SAMPLE_RATE;
    }
  };
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      writer ??= open(meta?.decoderConfig);
      const frame = Math.round((chunk.timestamp * o.fps) / 1e6);
      addSound(frame / o.fps + 0.5);
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      writer.addVideo(data, frame, chunk.type === 'key');
    },
    error: (e) => {
      failure = e;
    },
  });
  let painter: FramePainter | null = null;
  const ui = createUiTurns();
  try {
    encoder.configure(config);
    painter = await createPainter(tl, o);
    for (let i = 0; i < frames; i++) {
      o.signal?.throwIfAborted();
      if (failure) throw failure as Error;
      const frame = await painter.paint(from + (i + 0.5) / o.fps, { timestamp: Math.round((i * 1e6) / o.fps), duration: Math.round(1e6 / o.fps) });
      encoder.encode(frame, { keyFrame: i % (o.fps * KEYFRAME_SECONDS) === 0 });
      frame.close();
      await ui.turn();
      while (encoder.encodeQueueSize > MAX_QUEUED_FRAMES && !failure) {
        o.signal?.throwIfAborted();
        await pause(2);
      }
      if (i % 10 === 0) o.onProgress?.(AUDIO_SHARE + (1 - AUDIO_SHARE) * (i / frames), `Frame ${i} of ${frames}`);
    }
    await encoder.flush();
    o.signal?.throwIfAborted();
    if (failure) throw failure as Error;
    addSound(Infinity);
    const done = writer as Mp4Writer | null;
    if (!done) throw new Error('The video encoder produced nothing.');
    return { blob: done.finish(), frames, seconds, video: videoChoice.label, audio: encoded && audioChoice ? audioChoice.label : null, renderer: painter.kind };
  } finally {
    ui.stop();
    if (encoder.state !== 'closed') encoder.close();
    painter?.dispose();
  }
}
