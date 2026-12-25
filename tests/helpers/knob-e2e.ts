import { type Page, type Locator } from '@playwright/test';
import { initializeHyphonAudio } from './boot';

export { initializeHyphonAudio, rackModule } from './boot';

export async function readSliderValue(slider: Locator): Promise<number> {
    const raw = await slider.getAttribute('aria-valuenow');
    return Number(raw ?? 0);
}

/**
 * Vertical drag on a hardware knob (up = increase). Uses the accessibility
 * slider overlay position as the knob center — the parent module captures input.
 */
export async function verticalDragKnob(
    page: Page,
    slider: Locator,
    deltaYPixels: number,
    options: { shift?: boolean; alt?: boolean } = {}
): Promise<void> {
    // Page-relative mouse coordinates only hit the knob when it is on screen: at the default
    // 1280x720 viewport the rack sits below the fold and the drag lands on whatever is there.
    // Centred, not merely "in view": Firefox scrolls just far enough to show the knob, which
    // leaves it under the fixed bottom bar, and the bar takes the drag.
    await slider.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
    const box = await slider.boundingBox();
    if (!box) throw new Error('Knob slider has no bounding box');

    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const endY = cy - deltaYPixels;

    if (options.shift) await page.keyboard.down('Shift');
    if (options.alt) await page.keyboard.down('Alt');

    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx, endY, { steps: 10 });
    await page.mouse.up();

    if (options.alt) await page.keyboard.up('Alt');
    if (options.shift) await page.keyboard.up('Shift');
}

/** @deprecated Prefer importing initializeHyphonAudio from `./boot` directly. */
export async function bootAndInit(page: Page): Promise<void> {
    await initializeHyphonAudio(page);
}
