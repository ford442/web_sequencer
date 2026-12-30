import { test, expect } from '@playwright/test';
import { HDR_PEAK } from '../src/stage/flashLimit';
import { initializeHyphonAudio } from './helpers/boot';
import { hdrLight, measureFlashes, measureLuminanceFlashes, p3Luminance } from './helpers/flashMeter';
import { BUSY, STAGE_LAUNCH_ARGS, bootOnGpu, gpuObjects, loadHook, openStage, stage } from './helpers/stage';

/**
 * STAGE in a real browser, on Chromium's software WebGPU adapter (helpers/stage.ts).
 * The video export is in stage-export.spec.ts: it takes as long as all of these together,
 * so CI gives each file its own job (.github/workflows/playwright-e2e.yml).
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'needs a software WebGPU adapter');

test.use({ launchOptions: { args: STAGE_LAUNCH_ARGS } });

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
  // The controls hide after 2.5 s without the pointer, which the software GPU can spend drawing HDR, and
  // hidden ones let the click through to the canvas. Go to the button first, as a person does: the move
  // shows them, and a pointer resting on them keeps them.
  const pressCalm = async () => {
    await calm.hover({ force: true });
    await calm.click();
  };
  await pressCalm();
  await expect.poll(canvas).toMatch(SDR);
  await pressCalm();
  await expect.poll(canvas).toBe(HDR);
  await page.evaluate(() => (window as unknown as { __screen: (hdr: boolean) => void }).__screen(false));
  await expect.poll(canvas).toMatch(SDR);
  await page.keyboard.press('Escape');
  expect(await gpuObjects(page)).toBe(0);
});
