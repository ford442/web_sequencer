import { test, expect, type Page } from '@playwright/test';
import { initializeHyphonAudio } from './helpers/boot';

/**
 * The 3D Studio is usable: its four panels (each a React root of its own) show
 * the app, edits and transport work from inside the scene, and there are two
 * ways back. The crashed-panel case is src/__tests__/App3DStudio.test.tsx.
 */

const PANELS = ['header', 'sequencer', 'keyboard', 'rack'];

async function openStudio(page: Page) {
    await page.getByRole('button', { name: 'Toggle 3D Studio View' }).click();
    for (const name of PANELS) {
        await expect(page.getByTestId(`studio-panel-${name}`)).toBeVisible({ timeout: 60_000 });
    }
}

async function expectNormalView(page: Page) {
    await expect(page.locator('#main-content')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('studio-panel-header')).toHaveCount(0);
}

test('3D studio: panels work, and EXIT and Escape both leave', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'WebGL in headless Firefox/WebKit CI is not reliable');
    // Keeps the camera and panels still: parallax would move a target as the pointer nears it.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await initializeHyphonAudio(page);

    await openStudio(page);
    await expect(page.getByRole('alert')).toHaveCount(0);

    const step = page.getByTestId('studio-panel-sequencer').getByTestId('step-kick-1');
    const before = await step.getAttribute('aria-pressed');
    await step.click();
    await expect(step).toHaveAttribute('aria-pressed', before === 'true' ? 'false' : 'true');

    const header = page.getByTestId('studio-panel-header');
    await header.getByRole('button', { name: 'Start Playback', exact: true }).click();
    await expect(header.getByRole('button', { name: 'Stop Playback', exact: true })).toBeVisible();
    // Space is the transport's here too.
    await page.keyboard.press('Space');
    await expect(header.getByRole('button', { name: 'Start Playback', exact: true })).toBeVisible();

    // An overlay opened from a panel covers the page, and takes Escape before the studio does.
    await page.getByTestId('studio-panel-keyboard').getByRole('button', { name: 'Show Keyboard Layout Guide' }).click();
    const guide = page.getByRole('dialog', { name: 'PIANO KEYBOARD' });
    await guide.getByRole('button', { name: 'Close guide', exact: true }).click({ trial: true });
    await page.keyboard.press('Escape');
    await expect(guide).toBeHidden();
    await expect(header).toBeVisible();

    await page.getByRole('button', { name: 'Exit 3D View' }).click();
    await expectNormalView(page);

    await openStudio(page);
    await page.keyboard.press('Escape');
    await expectNormalView(page);

    expect(pageErrors).toEqual([]);
});
