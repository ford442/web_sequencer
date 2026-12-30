import { expect, test, type Browser, type BrowserContextOptions, type CDPSession, type Locator, type Page } from '@playwright/test';
import { initializeHyphonAudio } from './helpers/boot';
import { readSliderValue, verticalDragKnob } from './helpers/knob-e2e';

/**
 * Parameter locks (docs/automation.md, "Parameter locks"): hold a step, turn a
 * knob, and that step remembers the value — with a mouse and with two fingers.
 *
 * `?collab=local` gives the page a readable project doc: what a second tab
 * would receive, and what undo walks.
 */

const QUERY = 'e2e=1&collab=local';

interface LockSong {
    pattern: { partA: { steps: unknown[]; locks?: Record<string, { values: Array<number | null> }> } };
    params: { synthA: { filterCutoff: number } };
}

const readSong = (page: Page) => page.evaluate(() => window.__HYPHON_COLLAB__!.readSong() as unknown as LockSong);
const cutoffLock = async (page: Page, step: number) => (await readSong(page)).pattern.partA.locks?.filterCutoff?.values[step] ?? null;
const hasNote = async (page: Page, step: number) => (await readSong(page)).pattern.partA.steps[step] !== null;

async function open(browser: Browser, options: BrowserContextOptions): Promise<Page> {
    const context = await browser.newContext(options);
    const page = await context.newPage();
    await initializeHyphonAudio(page, { query: QUERY });
    await page.waitForFunction(() => !!window.__HYPHON_COLLAB__, null, { timeout: 60_000 });
    return page;
}

/** The first empty lead step, and where the knob stands. */
async function setUp(page: Page) {
    const cutoff = page.getByRole('slider', { name: /^CUTOFF/i }).first();
    await expect(cutoff).toBeVisible({ timeout: 30_000 });
    await cutoff.focus();
    await cutoff.press('Home');
    for (let i = 0; i < 6; i++) await cutoff.press('ArrowUp');
    const song = await readSong(page);
    const step = song.pattern.partA.steps.findIndex((s, i) => s === null && i > 0);
    expect(step).toBeGreaterThan(0);
    return { cutoff, step, cell: page.getByTestId(`step-partA-${step}`), patch: song.params.synthA.filterCutoff, knob: await readSliderValue(cutoff) };
}

const centre = async (target: Locator) => {
    const box = await target.boundingBox();
    if (!box) throw new Error('no bounding box');
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

test.describe('parameter locks', () => {
    test('mouse: hold a step, turn CUTOFF, let go', async ({ browser }) => {
        const page = await open(browser, { viewport: { width: 1600, height: 1400 } });
        try {
            const { cutoff, step, cell, patch, knob } = await setUp(page);
            const bar = page.getByTestId('param-lock-bar');

            // A click is still a click: it adds a note, and no lock bar shows.
            const at = await centre(cell);
            await page.mouse.click(at.x, at.y);
            await expect.poll(() => hasNote(page, step)).toBe(true);
            await expect(bar).toHaveCount(0);
            await page.keyboard.press('ControlOrMeta+z');
            await expect.poll(() => hasNote(page, step)).toBe(false);

            // Held, the step stays held after the button comes up, and has not become a note.
            await page.mouse.move(at.x, at.y);
            await page.mouse.down();
            await expect(bar).toBeVisible();
            await page.mouse.up();
            await expect(cell).toHaveAttribute('data-held', '');
            expect(await hasNote(page, step)).toBe(false);

            await verticalDragKnob(page, cutoff, 60);
            await expect.poll(() => cutoffLock(page, step)).toBeGreaterThan(knob / 100);
            const locked = (await cutoffLock(page, step))!;
            await expect(cutoff).toHaveAttribute('data-lock', locked.toFixed(3));
            await expect(cell).toHaveAttribute('data-locks', '0');
            await expect(cell).toHaveAttribute('aria-label', /parameter locks/);

            // Let go: the knob is back on the patch, which never moved.
            await page.keyboard.press('Escape');
            await expect(bar).toHaveCount(0);
            await expect(cutoff).not.toHaveAttribute('data-lock');
            expect(await readSliderValue(cutoff)).toBe(knob);
            expect((await readSong(page)).params.synthA.filterCutoff).toBe(patch);

            // Undo takes the lock away, redo brings it back.
            await page.keyboard.press('ControlOrMeta+z');
            await expect.poll(() => cutoffLock(page, step)).toBeNull();
            await expect(cell).not.toHaveAttribute('data-locks');
            await page.keyboard.press('ControlOrMeta+Shift+z');
            await expect.poll(() => cutoffLock(page, step)).toBe(locked);

            // CLEAR PATTERN takes every lock. The knob drag scrolled the page, and `page.mouse` does not
            // scroll back: where the warning banner is tall (Firefox) the step is then underneath it.
            await cell.scrollIntoViewIfNeeded();
            const again = await centre(cell);
            await page.mouse.move(again.x, again.y);
            await page.mouse.down();
            await expect(bar).toBeVisible();
            await page.mouse.up();
            await bar.getByRole('button', { name: 'CLEAR PATTERN' }).click();
            await expect.poll(() => cutoffLock(page, step)).toBeNull();
            await bar.getByRole('button', { name: 'DONE' }).click();
            await expect(bar).toHaveCount(0);
        } finally {
            await page.context().close();
        }
    });

    test('touch: hold a step with one finger, turn CUTOFF with another', async ({ browser, browserName }) => {
        test.skip(browserName !== 'chromium', 'two real touch points need the Chrome DevTools Protocol');
        const page = await open(browser, { viewport: { width: 1024, height: 1366 }, hasTouch: true });
        try {
            const { cutoff, step, cell, patch, knob } = await setUp(page);
            const cdp: CDPSession = await page.context().newCDPSession(page);
            type Finger = { id: number; x: number; y: number };
            const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: Finger[]) =>
                cdp.send('Input.dispatchTouchEvent', { type, touchPoints });

            // Both have to be on screen at once: two fingers do not scroll.
            await cell.evaluate((el) => el.scrollIntoView({ block: 'end' }));
            await cutoff.evaluate((el) => el.scrollIntoView({ block: 'nearest' }));
            await expect(cell).toBeInViewport({ ratio: 1 });
            await expect(cutoff).toBeInViewport({ ratio: 1 });
            const onStep: Finger = { id: 1, ...(await centre(cell)) };
            const onKnob: Finger = { id: 2, ...(await centre(cutoff)) };

            await touch('touchStart', [onStep]);
            await expect(cell).toHaveAttribute('data-held', '');
            await touch('touchStart', [onStep, onKnob]);
            for (let dy = 6; dy <= 60; dy += 6) await touch('touchMove', [onStep, { ...onKnob, y: onKnob.y - dy }]);
            await expect.poll(() => cutoffLock(page, step)).toBeGreaterThan(knob / 100);
            await expect(cutoff).toHaveAttribute('data-lock');
            await touch('touchEnd', [onStep]);
            await touch('touchEnd', []);

            await expect(cell).not.toHaveAttribute('data-held');
            await expect(cutoff).not.toHaveAttribute('data-lock');
            expect(await readSliderValue(cutoff)).toBe(knob);
            const song = await readSong(page);
            expect(song.params.synthA.filterCutoff).toBe(patch);
            expect(song.pattern.partA.steps[step]).toBeNull(); // no accidental note
            await expect(cell).toHaveAttribute('data-locks', '0');

            // And a tap still toggles the step.
            await touch('touchStart', [onStep]);
            await touch('touchEnd', []);
            await expect.poll(() => hasNote(page, step)).toBe(true);
        } finally {
            await page.context().close();
        }
    });
});
