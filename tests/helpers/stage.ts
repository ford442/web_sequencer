import { expect, type Page } from '@playwright/test';
import type { TestSong } from '../../src/stage/testSong';
import { initializeHyphonAudio } from './boot';

/**
 * Shared by the STAGE specs (stage.spec.ts, stage-export.spec.ts). They run on Chromium's
 * software WebGPU adapter (the flags are explained in gfx-perf.spec.ts).
 */
export const STAGE_LAUNCH_ARGS = [
  '--autoplay-policy=no-user-gesture-required',
  '--enable-unsafe-webgpu',
  '--use-webgpu-adapter=swiftshader',
  '--enable-features=Vulkan',
  '--use-vulkan=swiftshader',
  '--use-angle=swiftshader',
];

/** As dense as a pattern gets: kick on every step at 180 BPM, accents and slides all the way. */
export const BUSY: TestSong = {
  tempo: 180, measures: 2, kick: 'x', snare: '-x',
  lead: [['C3', 1, false], ['G3', 0.7, false], ['D#4', 0.7, false], ['A#2', 1, true]],
};

export const stage = (page: Page) => page.getByTestId('stage');
export const gpuObjects = (page: Page) => page.evaluate(() => window.__HYPHON_STAGE__?.gpuObjects() ?? -1);

/** STAGE leaves a software adapter alone unless it is told to use it. */
export async function bootOnGpu(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem('hyphon.graphicsQuality', 'high'));
  await initializeHyphonAudio(page);
}

export async function openStage(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Open STAGE' }).click();
  await expect(stage(page)).toBeVisible();
  await page.waitForFunction(() => (window.__HYPHON_STAGE__?.gpuObjects() ?? 0) > 0);
}

/** Load STAGE's code (and its test hook) with STAGE itself closed again. */
export async function loadHook(page: Page): Promise<void> {
  await openStage(page);
  await page.keyboard.press('Escape');
  await expect(stage(page)).toBeHidden();
}
