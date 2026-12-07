import { test, expect, type Page } from '@playwright/test';
import { initializeHyphonAudio, openRackModule, select303Voice } from './helpers/boot';

/**
 * E2E: the openrb-338 303 voices in both builds (#1730).
 *
 * Run against the dist the same env built:
 *   - default (`pnpm run build`; openrb-338 is bundled, the project being
 *     GPL-3.0-or-later): the module loads once and the voice plays it, with
 *     no fallback report;
 *   - stub (`HYPHON_OPENRB338=0 pnpm run build`, then this spec with the same
 *     env): stock fallback, a fallback report, and not one request for
 *     openrb338.wasm.
 *
 * Boots with `chassis=off` like every rack spec (initializeHyphonAudio).
 */

const BUNDLED = process.env.HYPHON_OPENRB338 !== '0';
const MODULE_REQUEST = /openrb338[^/]*\.wasm(\?|$)/;

function watch(page: Page) {
    const moduleRequests: string[] = [];
    const fallbackReports: string[] = [];
    page.on('request', (request) => {
        if (MODULE_REQUEST.test(request.url())) moduleRequests.push(request.url());
    });
    page.on('console', (msg) => {
        if (/\[TB303\] Model "openrb338-/.test(msg.text())) fallbackReports.push(msg.text());
    });
    return { moduleRequests, fallbackReports };
}

test(`openrb-338 voice on BASS 2 (${BUNDLED ? 'default build, module bundled' : 'HYPHON_OPENRB338=0 stub build'})`, async ({ page }) => {
    const seen = watch(page);
    await initializeHyphonAudio(page, { allowConsoleNoise: true });

    const bass2 = await openRackModule(page, 'BASS 2');
    const voiceGroup = bass2.getByRole('group', { name: /303 voice selection/i });
    await select303Voice(bass2, /Select openrb-338 2\.0 voice/i);
    await expect(voiceGroup.getByRole('button', { name: /Select openrb-338 2\.0 voice/i })).toHaveAttribute('aria-pressed', 'true');
    await expect(voiceGroup.getByLabel('openrb-338 engine family active')).toBeVisible();

    if (BUNDLED) {
        await expect.poll(() => seen.moduleRequests.length).toBe(1);
        // The module is in: plain GPL pills, no stub line, no fallback report.
        await expect(voiceGroup.getByText('GPL', { exact: true })).toHaveCount(2);
        await expect(voiceGroup.getByText('GPL · stub')).toHaveCount(0);
        await expect(bass2.getByText(/plays Stock Open303/)).toHaveCount(0);
        // Vintage ↔ 2.0 reuses the loaded module.
        await bass2.getByRole('radio', { name: 'openrb-338 Vintage mode' }).click();
        await expect(bass2.getByRole('radio', { name: 'openrb-338 Vintage mode' })).toHaveAttribute('aria-checked', 'true');
        await page.waitForTimeout(500);
        expect(seen.moduleRequests).toHaveLength(1);
        expect(seen.fallbackReports).toEqual([]);
    } else {
        await expect(bass2.getByText(/openrb-338 module not bundled · plays Stock Open303/)).toBeVisible();
        await expect(voiceGroup.getByText('GPL · stub')).toHaveCount(2);
        await expect.poll(() => seen.fallbackReports.length).toBeGreaterThan(0);
        expect(seen.fallbackReports.join('\n')).toContain('not bundled');
        await page.waitForTimeout(500);
        expect(seen.moduleRequests).toEqual([]);
    }
});
