import { writeFileSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import { HDR_PEAK } from '../src/stage/flashLimit';
import type { TestSong } from '../src/stage/testSong';
import { initializeHyphonAudio } from './helpers/boot';
import { hdrLight, measureFlashes, measureLuminanceFlashes, p3Luminance } from './helpers/flashMeter';
import { readMp4 } from './helpers/mp4Reader';

/**
 * STAGE and the video export in a real browser, on Chromium's software WebGPU
 * adapter (the flags are explained in gfx-perf.spec.ts).
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'needs a software WebGPU adapter');

test.use({
  launchOptions: {
    args: [
      '--autoplay-policy=no-user-gesture-required',
      '--enable-unsafe-webgpu',
      '--use-webgpu-adapter=swiftshader',
      '--enable-features=Vulkan',
      '--use-vulkan=swiftshader',
      '--use-angle=swiftshader',
    ],
  },
});

/** As dense as a pattern gets: kick on every step at 180 BPM, accents and slides all the way. */
const BUSY: TestSong = {
  tempo: 180, measures: 2, kick: 'x', snare: '-x',
  lead: [['C3', 1, false], ['G3', 0.7, false], ['D#4', 0.7, false], ['A#2', 1, true]],
};

const stage = (page: Page) => page.getByTestId('stage');
const gpuObjects = (page: Page) => page.evaluate(() => window.__HYPHON_STAGE__?.gpuObjects() ?? -1);

/** STAGE leaves a software adapter alone unless it is told to use it. */
async function bootOnGpu(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem('hyphon.graphicsQuality', 'high'));
  await initializeHyphonAudio(page);
}

async function openStage(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Open STAGE' }).click();
  await expect(stage(page)).toBeVisible();
  await page.waitForFunction(() => (window.__HYPHON_STAGE__?.gpuObjects() ?? 0) > 0);
}

/** Load STAGE's code (and its test hook) with STAGE itself closed again. */
async function loadHook(page: Page): Promise<void> {
  await openStage(page);
  await page.keyboard.press('Escape');
  await expect(stage(page)).toBeHidden();
}

test('STAGE plays, hides its controls, and Escape gives everything back', async ({ page }) => {
  await bootOnGpu(page);
  await openStage(page);
  const controls = page.getByTestId('stage-controls');
  await page.mouse.move(300, 300);
  await expect(controls).toHaveCSS('opacity', '1');
  await controls.getByRole('button', { name: 'PLAY' }).click();
  await expect(controls.getByRole('button', { name: 'STOP' })).toBeVisible();
  for (const scene of ['PANEL', 'WORDS', 'ACID']) {
    await controls.getByRole('button', { name: scene, exact: true }).click();
    await expect(controls.getByRole('button', { name: scene, exact: true })).toHaveAttribute('aria-pressed', 'true');
  }
  await page.mouse.move(300, 300);
  await expect(controls).toHaveCSS('opacity', '0', { timeout: 10_000 });
  await page.mouse.move(320, 320);
  await expect(controls).toHaveCSS('opacity', '1');

  await page.keyboard.press('Escape');
  await expect(stage(page)).toBeHidden();
  expect(await gpuObjects(page)).toBe(0);
  // Escape was STAGE's alone: the transport did not stop.
  await expect(page.getByRole('button', { name: 'Stop Playback', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
});

test('a software GPU is left to the audio: STAGE says so and paints the simple scene', async ({ page }) => {
  await initializeHyphonAudio(page);
  await page.getByRole('button', { name: 'Open STAGE' }).click();
  await expect(stage(page).getByRole('status')).toContainText('Simple STAGE: this GPU is too slow');
  const painted = () => stage(page).locator('canvas').nth(1).evaluate((canvas: HTMLCanvasElement) => {
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    return data.some((v, i) => i % 4 !== 3 && v > 60);
  });
  await expect.poll(painted).toBe(true);
  expect(await gpuObjects(page)).toBe(0);
  await page.getByRole('button', { name: 'EXIT', exact: true }).click();
  await expect(stage(page)).toBeHidden();
});

test('the same song, seed and time give the same frame', async ({ page }) => {
  await bootOnGpu(page);
  await loadHook(page);
  const hashes = (times: number[], scene: 'acid' | 'panel' | 'words') =>
    page.evaluate(([input, at, id]) => window.__HYPHON_STAGE__!.frameHashes(input, at, 320, 180, { scene: id, calm: false, flashes: true }), [BUSY, times, scene] as const);
  for (const scene of ['acid', 'panel', 'words'] as const) {
    const first = await hashes([0.5, 1.51, 2.02], scene);
    expect(new Set(first).size).toBe(3);
    // Two runs; and a frame does not depend on which frames were drawn before it.
    expect(await hashes([0.5, 1.51, 2.02], scene)).toEqual(first);
    expect(await hashes([2.02, 0.5, 1.51], scene)).toEqual([first[2], first[0], first[1]]);
    const run = await hashes(Array.from({ length: 31 }, (_, i) => 1.51 + (i * 0.51) / 30), scene);
    expect([run[0], run[30]]).toEqual([first[1], first[2]]);
  }
  expect(await gpuObjects(page)).toBe(0);
});

test('no scene flashes more than three times in a second, however busy the song', async ({ page }) => {
  await bootOnGpu(page);
  await loadHook(page);
  const frames = async (scene: 'acid' | 'panel' | 'words', calm: boolean, hdr: boolean) =>
    new Uint8Array(Buffer.from(await page.evaluate(([input, id, quiet, high]) => window.__HYPHON_STAGE__!.frames(
      input, { scene: id, calm: quiet, flashes: true }, { output: { hdr: high, msaa: false } },
    ), [BUSY, scene, calm, hdr] as const), 'base64'));
  for (const scene of ['acid', 'panel', 'words'] as const) {
    // On an HDR display the same rule holds, and nothing passes the peak. (CALM is never HDR.)
    const light = hdrLight(await frames(scene, false, true));
    const high = measureLuminanceFlashes(p3Luminance(light), 128 * 72, 30, true);
    const peak = light.reduce((most, v, i) => (i % 4 === 3 ? most : Math.max(most, v)), 0);
    console.log(`${scene} HDR: ${high.worst} flashes, mean luminance swings by ${high.swing.toFixed(3)}, brightest channel ${peak.toFixed(2)}`);
    expect(high.worst, `${scene} HDR`).toBeLessThanOrEqual(3);
    expect(peak, `${scene} goes above SDR white`).toBeGreaterThan(1.1);
    // Half a dither step of room.
    expect(peak).toBeLessThanOrEqual(HDR_PEAK * 1.01);

    for (const calm of [false, true]) {
      const { worst, swing } = measureFlashes(await frames(scene, calm, false), 128 * 72, 30);
      console.log(`${scene}${calm ? ' calm' : ''}: ${worst} flashes, mean luminance swings by ${swing.toFixed(3)}`);
      expect(worst, `${scene}${calm ? ' calm' : ''}`).toBeLessThanOrEqual(calm ? 0 : 3);
    }
  }
});

test('on an HDR display the canvas is HDR, and SDR again on CALM or another screen', async ({ page }) => {
  // Headless Chromium has no HDR display to give, but its canvas takes the configuration.
  await page.addInitScript(() => {
    const native = window.matchMedia.bind(window);
    const range = Object.assign(new EventTarget(), { matches: true, media: '(dynamic-range: high)' });
    window.matchMedia = (query) => (query === range.media ? range as unknown as MediaQueryList : native(query));
    (window as unknown as { __screen: (hdr: boolean) => void }).__screen = (hdr) => {
      range.matches = hdr;
      range.dispatchEvent(new Event('change'));
    };
  });
  await bootOnGpu(page);
  await openStage(page);
  const canvas = () => stage(page).locator('canvas').first().evaluate((c: HTMLCanvasElement) => {
    const now = (c.getContext('webgpu') as GPUCanvasContext).getConfiguration();
    return `${now?.format} ${now?.colorSpace} ${now?.toneMapping?.mode}`;
  });
  const HDR = 'rgba16float display-p3 extended';
  const SDR = /^(bgra|rgba)8unorm srgb standard$/;
  await expect.poll(canvas).toBe(HDR);
  const calm = page.getByTestId('stage-controls').getByRole('button', { name: 'CALM' });
  await calm.click();
  await expect.poll(canvas).toMatch(SDR);
  await calm.click();
  await expect.poll(canvas).toBe(HDR);
  await page.evaluate(() => (window as unknown as { __screen: (hdr: boolean) => void }).__screen(false));
  await expect.poll(canvas).toMatch(SDR);
  await page.keyboard.press('Escape');
  expect(await gpuObjects(page)).toBe(0);
});

test('a 3-minute click track keeps flash and click within one frame at 60 fps', async ({ page }) => {
  test.setTimeout(600_000); // 10,800 frames, drawn and encoded by the CPU
  await bootOnGpu(page);
  await loadHook(page);
  // One kick a beat at a tempo whose beats fall on no whole frame or sample.
  const click: TestSong = { tempo: 127, measures: 48, kick: 'x---' };
  const beat = 60 / 127;
  const beats = 48 * 8;
  const started = Date.now();
  const base64 = await page.evaluate(async (input) => {
    const { blob } = await window.__HYPHON_STAGE__!.exportVideo(input, { scene: 'acid', width: 160, height: 90, fps: 60, calm: false, flashes: true });
    const url = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.readAsDataURL(blob);
    });
    return url.slice(url.indexOf(',') + 1);
  }, click);
  console.log(`export took ${((Date.now() - started) / 1000).toFixed(1)} s`);
  const file = new Uint8Array(Buffer.from(base64, 'base64'));
  if (process.env.STAGE_CLIP) writeFileSync(process.env.STAGE_CLIP, file);
  const { order, tracks } = readMp4(file);
  expect(order).toEqual(['ftyp', 'moov', 'mdat']);
  const [video, audio] = tracks;
  expect(audio.codec).toBe('Opus');
  expect(video.samples).toHaveLength(Math.round(beats * beat * 60));
  expect(video.duration).toBeCloseTo(beats * beat, 1);
  expect(audio.duration).toBeCloseTo(beats * beat, 2);

  const heard = await page.evaluate(async ({ data, video, audio, avcC }) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const cut = ({ offset, size }: { offset: number; size: number }) => bytes.slice(offset, offset + size);
    // Mean brightness of every frame.
    const light: number[] = [];
    const pictures = new VideoDecoder({
      output: (frame) => {
        const plane = new Uint8Array(frame.allocationSize());
        const index = light.push(0) - 1;
        const { codedWidth, codedHeight } = frame;
        void frame.copyTo(plane).then(([y]) => {
          let sum = 0;
          for (let row = 0; row < codedHeight; row++) for (let x = 0; x < codedWidth; x++) sum += plane[y.offset + row * y.stride + x];
          light[index] = sum / (codedWidth * codedHeight);
          frame.close();
        });
      },
      error: (e) => { throw e; },
    });
    // Builds of Chromium differ in whether they carry H.264.
    const hex = avcC.slice(1, 4).map((v) => v.toString(16).padStart(2, '0')).join('');
    pictures.configure(avcC.length > 0 ? { codec: `avc1.${hex}`, description: new Uint8Array(avcC) } : { codec: 'vp09.00.41.08' });
    for (const s of video) {
      pictures.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: Math.round(s.time * 1e6), data: cut(s) }));
      while (pictures.decodeQueueSize > 30) await new Promise((r) => setTimeout(r, 1));
    }
    await pictures.flush();
    pictures.close();
    // Level of every millisecond of sound, in file time.
    const level: number[] = [];
    const sound = new AudioDecoder({
      output: (chunk) => {
        const pcm = new Float32Array(chunk.numberOfFrames);
        chunk.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
        pcm.forEach((v, i) => {
          const ms = Math.floor(chunk.timestamp / 1000 + (i * 1000) / chunk.sampleRate);
          level[ms] = Math.max(level[ms] ?? 0, Math.abs(v));
        });
        chunk.close();
      },
      error: (e) => { throw e; },
    });
    sound.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
    for (const s of audio) sound.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(s.time * 1e6), data: cut(s) }));
    await sound.flush();
    sound.close();
    await new Promise((r) => setTimeout(r, 200));
    return { light, level: Array.from(level, (v) => v ?? 0) };
  }, { data: base64, video: video.samples, audio: audio.samples, avcC: video.codec === 'avc1' ? [...video.config] : [] });

  const frame = 1 / 60;
  let worst = 0;
  for (let n = 1; n < beats; n++) {
    const due = n * beat;
    // The click: the first millisecond around the beat that is loud against the ones before it.
    const from = Math.round(due * 1000) - 40;
    const quiet = Math.max(...heard.level.slice(from, from + 15));
    const clickAt = (from + heard.level.slice(from, from + 90).findIndex((v) => v > quiet + 0.05)) / 1000;
    // The flash: the biggest rise from one frame to the next.
    const near = Math.round(due * 60) - 4;
    const rises = Array.from({ length: 9 }, (_, i) => heard.light[near + i] - heard.light[near + i - 1]);
    const flashAt = (near + rises.indexOf(Math.max(...rises))) * frame;
    expect(Math.max(...rises), `flash at beat ${n}`).toBeGreaterThan(0.5);
    worst = Math.max(worst, Math.abs(flashAt - clickAt));
  }
  console.log(`worst flash–click distance over ${beats - 1} beats: ${(worst * 1000).toFixed(1)} ms`);
  expect(worst).toBeLessThanOrEqual(frame);
  expect(await gpuObjects(page)).toBe(0);
});

test('cancelling an export gives everything back', async ({ page }) => {
  await bootOnGpu(page);
  await loadHook(page);
  await page.getByRole('button', { name: 'Export video', exact: true }).click();
  const panel = page.getByRole('dialog', { name: 'EXPORT VIDEO' });
  await panel.getByLabel('Size').selectOption({ label: '720p' });
  await panel.getByRole('button', { name: 'Export MP4' }).click();
  await expect(panel.getByRole('status')).toContainText(/Frame \d+ of/, { timeout: 60_000 });
  expect(await gpuObjects(page)).toBeGreaterThan(0);
  await panel.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => gpuObjects(page)).toBe(0);
  await expect(panel.getByRole('button', { name: 'Export MP4' })).toBeEnabled();
  await panel.getByRole('button', { name: 'Close' }).click();
  await expect(panel).toBeHidden();
});
