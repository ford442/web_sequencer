import { expect, test } from '@playwright/test';
import { initializeHyphonAudio } from './helpers/boot';
import { readSliderValue, verticalDragKnob } from './helpers/knob-e2e';

/**
 * Modulators (docs/automation.md, "Modulators"): add an LFO, ASSIGN it by
 * turning a knob, and hear and see it move while the knob stays where it is.
 */

interface ModSong {
    params: { synthA: { filterCutoff: number } };
    modulation?: { sources: Array<{ destinations: Array<{ target: string; parameter: string; depth: number }> }> };
}

test('an LFO assigned by turning CUTOFF moves it while the song plays, and leaves the knob alone', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1200 });
    await initializeHyphonAudio(page, { query: 'e2e=1&collab=local' });
    await page.waitForFunction(() => !!window.__HYPHON_COLLAB__, null, { timeout: 60_000 });
    const readSong = () => page.evaluate(() => window.__HYPHON_COLLAB__!.readSong() as unknown as ModSong);

    const cutoff = page.getByRole('slider', { name: /^CUTOFF/i }).first();
    await expect(cutoff).toBeVisible({ timeout: 30_000 });
    await cutoff.focus();
    await cutoff.press('Home');
    for (let i = 0; i < 8; i++) await cutoff.press('ArrowUp');
    const { filterCutoff } = (await readSong()).params.synthA;
    const knob = await readSliderValue(cutoff);

    await page.getByRole('button', { name: 'Toggle Modulators' }).click();
    await page.getByRole('button', { name: 'Add LFO' }).click();
    await page.getByRole('combobox', { name: '1 LFO rate' }).selectOption('1/4');
    await page.getByRole('button', { name: 'Assign 1 LFO' }).click();
    const bar = page.getByTestId('mod-assign-bar');
    await expect(bar).toBeVisible();

    await verticalDragKnob(page, cutoff, 40);
    const destination = async () => (await readSong()).modulation?.sources[0].destinations[0];
    await expect.poll(async () => (await destination())?.depth ?? 0).toBeGreaterThan(0.05);
    expect(await destination()).toMatchObject({ target: 'synthA', parameter: 'filterCutoff' });
    await expect(bar).toContainText('SYNTH A FILTER CUTOFF +');
    await page.keyboard.press('Escape');
    await expect(bar).toHaveCount(0);

    // The knob is where it was, with a ring over the range.
    expect((await readSong()).params.synthA.filterCutoff).toBe(filterCutoff);
    expect(await readSliderValue(cutoff)).toBe(knob);
    const dot = page.getByTestId('mod-dot-synthA-filterCutoff');
    await expect(dot).toBeHidden();

    await page.getByRole('button', { name: 'Start Playback', exact: true }).click();
    await expect(dot).toBeVisible();
    const seen = new Set<string>();
    await expect.poll(async () => seen.add(await dot.evaluate((el) => el.style.transform)).size, { intervals: [60] }).toBeGreaterThan(8);

    await page.getByRole('button', { name: 'Stop Playback', exact: true }).click();
    await expect(dot).toBeHidden();
    expect((await readSong()).params.synthA.filterCutoff).toBe(filterCutoff);
});
