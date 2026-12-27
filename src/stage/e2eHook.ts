/** `?e2e=1` only: what `tests/stage.spec.ts` drives. Loaded by StageRoot, never by the app. */
import { probeWebGPU } from '@/engines/backends/webgpuProbe';
import { exportVideo, type VideoExportOptions } from './export/exportVideo';
import { glyphSetFor, stageFontReady } from './gpu/glyphAtlas';
import { stageGpuObjects } from './gpu/resourceScope';
import { createStageRenderer, type StageRenderOptions } from './gpu/stageRenderer';
import { stageSongOf } from './stageSong';
import { testSong, type TestSong } from './testSong';
import { buildStageTimeline } from './timeline';

async function renderPixels(song: TestSong, times: number[], width: number, height: number, options: StageRenderOptions): Promise<Uint8Array[]> {
  const { device } = await probeWebGPU();
  if (!device) throw new Error('no WebGPU');
  await stageFontReady();
  const tl = buildStageTimeline(stageSongOf(testSong(song)));
  const renderer = await createStageRenderer(device, 'rgba8unorm', glyphSetFor(tl));
  const target = device.createTexture({ size: [width, height], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const read = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const out: Uint8Array[] = [];
  for (const time of times) {
    renderer.render(tl, time, target, options);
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

const hook = {
  gpuObjects: stageGpuObjects,
  exportVideo: (song: TestSong, options: VideoExportOptions) => exportVideo(testSong(song), options),
  /** SHA-256 of the frames at `times`, drawn in this order by one renderer. */
  async frameHashes(song: TestSong, times: number[], width: number, height: number, options: StageRenderOptions): Promise<string[]> {
    const frames = await renderPixels(song, times, width, height, options);
    return Promise.all(frames.map(async (f) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', f as BufferSource))].map((b) => b.toString(16).padStart(2, '0')).join('')));
  },
  /** The frames of `seconds` from `from` on, as raw RGBA in base64, for `tests/helpers/flashMeter.ts`. */
  async frames(song: TestSong, options: StageRenderOptions, { from = 0.5, seconds = 3, fps = 30, width = 128, height = 72 } = {}): Promise<string> {
    const times = Array.from({ length: seconds * fps }, (_, i) => from + (i + 0.5) / fps);
    const reader = new FileReader();
    const pixels = await renderPixels(song, times, width, height, options);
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
