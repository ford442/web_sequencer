import { test, expect, type Page } from '@playwright/test';
import { initializeHyphonAudio } from './helpers/boot';

/**
 * Idle graphics cost (#1795), read from the `?perf=gfx` probe: with the curve
 * editor open and nothing happening, the page submits no GPU work.
 *
 * Chromium only, on its software WebGPU adapter. These flags are what lets a
 * runner without a GPU keep a device that draws to a canvas; with the default
 * ones the first submit loses it and the page would pass by drawing nothing.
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

const curveEditorScene = (page: Page) =>
    page.evaluate(() => window.__HYPHON_GFX_PERF__?.report().find((r) => r.scene === 'curve-editor') ?? null);

test('the curve editor submits GPU work for an edit, and none while it sits open', async ({ page }) => {
    await initializeHyphonAudio(page, { query: 'e2e=1&perf=gfx' });
    await page.getByRole('button', { name: 'Toggle Arrangement' }).click();
    const timeline = page.getByRole('region', { name: 'Arrangement timeline' });
    await timeline.getByRole('button', { name: 'Add LEAD clip' }).click();
    const panel = timeline.getByRole('group', { name: 'Clip automation' });
    await panel.getByRole('button', { name: '+ LANE' }).click();
    const editor = panel.getByRole('img', { name: /Curve editor for Cutoff/ });
    await expect(editor).toBeVisible();

    // The probe drops the window in which the editor opened: edit it once it
    // watches. Without a working GPU canvas this stays 0 and the test fails.
    await expect.poll(async () => (await curveEditorScene(page))?.seconds ?? 0).toBeGreaterThanOrEqual(1);
    const box = await editor.boundingBox();
    if (!box) throw new Error('curve editor has no box');
    await editor.click({ position: { x: box.width / 2, y: box.height / 2 } });
    await expect.poll(async () => (await curveEditorScene(page))?.gpuSubmitsPerSecond ?? 0).toBeGreaterThan(0);

    await page.mouse.move(0, 0);
    await page.waitForTimeout(1000);
    await page.evaluate(() => window.__HYPHON_GFX_PERF__?.reset());
    await expect.poll(async () => (await curveEditorScene(page))?.seconds ?? 0).toBeGreaterThanOrEqual(3);
    expect(await curveEditorScene(page)).toMatchObject({ gpuSubmitsPerSecond: 0 });
});
