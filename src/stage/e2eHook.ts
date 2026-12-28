/** `?e2e=1` only: what `tests/stage.spec.ts` drives. Loaded by StageRoot, never by the app. */
import { probeWebGPU } from '@/engines/backends/webgpuProbe';
import { exportVideo, type VideoExportOptions } from './export/exportVideo';
import { glyphSetFor, stageFontReady } from './gpu/glyphAtlas';
import { stageGpuObjects } from './gpu/resourceScope';
import { createStageRenderer, type StageRenderOptions } from './gpu/stageRenderer';
import { SDR_OUTPUT, type StageOutput } from './stageOutput';
import { stageSongOf } from './stageSong';
import { testSong, type TestSong } from './testSong';
import { buildStageTimeline } from './timeline';

async function renderPixels(song: TestSong, times: number[], width: number, height: number, options: StageRenderOptions, output = SDR_OUTPUT): Promise<Uint8Array[]> {
  const { device } = await probeWebGPU();
  if (!device) throw new Error('no WebGPU');
  await stageFontReady();
  const tl = buildStageTimeline(stageSongOf(testSong(song)));
  const renderer = await createStageRenderer(device, 'rgba8unorm', glyphSetFor(tl));
  for (const part of ['hdr', 'msaa'] as const) if (output[part]) await renderer.prepare(part);
  const target = device.createTexture({ size: [width, height], format: output.hdr ? 'rgba16float' : 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const bytesPerRow = Math.ceil((width * (output.hdr ? 8 : 4)) / 256) * 256;
  const read = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const out: Uint8Array[] = [];
  for (const time of times) {
    renderer.render(tl, time, target, options, output);
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow }, [width, height]);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    out.push(new Uint8Array(read.getMappedRange()).slice());
    read.unmap();
  }
  renderer.dispose();
  target.destroy();
  read.destroy();
  return out;
}

/** Mean GPU time of a live frame in ms: one at a time, as STAGE draws them. */
async function frameMs(song: TestSong, width: number, height: number, options: StageRenderOptions, output: StageOutput, frames: number): Promise<number> {
  const { device } = await probeWebGPU();
  if (!device) throw new Error('no WebGPU');
  const tl = buildStageTimeline(stageSongOf(testSong(song)));
  const renderer = await createStageRenderer(device, 'rgba8unorm', glyphSetFor(tl));
  if (output.msaa) await renderer.prepare('msaa');
  const target = device.createTexture({ size: [width, height], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT });
  let started = 0;
  // The first few make the textures and warm the pipelines up.
  for (let i = -5; i < frames; i++) {
    if (i === 0) started = performance.now();
    renderer.render(tl, 0.5 + i / 60, target, { ...options, live: true }, { ...output, hdr: false });
    await device.queue.onSubmittedWorkDone();
  }
  const ms = (performance.now() - started) / frames;
  renderer.dispose();
  target.destroy();
  return ms;
}

const hook = {
  frameMs,
  gpuObjects: stageGpuObjects,
  exportVideo: (song: TestSong, options: VideoExportOptions) => exportVideo(testSong(song), options),
  /** SHA-256 of the frames at `times`, drawn in this order by one renderer. */
  async frameHashes(song: TestSong, times: number[], width: number, height: number, options: StageRenderOptions): Promise<string[]> {
    const frames = await renderPixels(song, times, width, height, options);
    return Promise.all(frames.map(async (f) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', f as BufferSource))].map((b) => b.toString(16).padStart(2, '0')).join('')));
  },
  /** The frames of `seconds` from `from` on, as raw RGBA in base64 (half floats in HDR), for `tests/helpers/flashMeter.ts`. */
  async frames(song: TestSong, options: StageRenderOptions, { from = 0.5, seconds = 3, fps = 30, width = 128, height = 72, output = SDR_OUTPUT } = {}): Promise<string> {
    const times = Array.from({ length: seconds * fps }, (_, i) => from + (i + 0.5) / fps);
    const reader = new FileReader();
    const pixels = await renderPixels(song, times, width, height, options, output);
    return new Promise((resolve) => {
      reader.onload = () => resolve((reader.result as string).split(',')[1]);
      reader.readAsDataURL(new Blob(pixels as BlobPart[]));
    });
  },
};

declare global {
  interface Window {
    __HYPHON_STAGE__?: typeof hook;
  }
}

window.__HYPHON_STAGE__ = hook;
