import { test, expect } from '@playwright/test';
import { initializeHyphonAudio } from './helpers/boot';
import { readSliderValue, verticalDragKnob } from './helpers/knob-e2e';

/**
 * The default layout (#1793). Most specs boot `?chassis=off`; a person who opens the app gets
 * the white chassis. This walks the everyday path there with ordinary clicks, so a control that
 * the chassis, the toolbar or a panel covers fails here. Chromium only.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'default-layout smoke path is Chromium only');

test('default layout: play, edit a step, turn a knob, open and close a modal', async ({ page }) => {
    await initializeHyphonAudio(page, { query: 'e2e=1&chassis=on' });
    await expect(page.locator('[data-chassis="white"]').first()).toBeVisible();

    // Play: the playhead moves across the steps.
    await page.getByRole('button', { name: 'Start Playback', exact: true }).click();
    const stop = page.getByRole('button', { name: 'Stop Playback', exact: true });
    await expect(stop).toBeVisible();
    const seen = new Set<number>();
    await expect
        .poll(async () => {
            const index = await page.evaluate(() => {
                const current = document.querySelector('.is-current');
                return current?.parentElement ? [...current.parentElement.children].indexOf(current) : -1;
            });
            if (index >= 0) seen.add(index);
            return seen.size;
        }, { message: 'distinct steps under the playhead', intervals: [50], timeout: 10_000 })
        .toBeGreaterThanOrEqual(3);
    await stop.click();

    // Edit a step: a click on an empty one puts a note there.
    const step = page.getByTestId('step-partA-1');
    await expect(step).toHaveAttribute('aria-pressed', 'false');
    await step.click();
    await expect(step).toHaveAttribute('aria-pressed', 'true');

    // Turn a knob: a drag upwards raises its value.
    const cutoff = page.getByRole('slider', { name: 'CUTOFF', exact: true }).first();
    const before = await readSliderValue(cutoff);
    await verticalDragKnob(page, cutoff, 60);
    await expect.poll(() => readSliderValue(cutoff)).toBeGreaterThan(before);

    // Open a modal from the bottom bar, and close it.
    await page.getByRole('button', { name: 'Export dry stems as ZIP' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
});
