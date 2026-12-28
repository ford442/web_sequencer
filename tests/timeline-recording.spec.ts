import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type { Arrangement, AudioClip } from '../src/types/song';
import { parseWav } from '../src/agent/audioMetrics';
import { initializeHyphonAudio } from './helpers/boot';
import { captureWorkletOutput, installLoopbackInput, playIntoLoopback, readMedia, takeCapture } from './helpers/loopback';
import { startPlaybackAndAwaitClock } from './helpers/rbs-e2e';

/**
 * Recording onto the timeline (#1812), through the real worklets, workers and
 * OPFS. The input is a cable from the page's output (`helpers/loopback.ts`), so
 * where a sound belongs is known to the sample.
 *
 * Chromium only: the fake input needs a running audio clock and a stream of the
 * context's own rate (see tests/global-setup.ts for Firefox).
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'the loopback input is a Chromium MediaStream');

const TEMPO = 120;
const STEP_SECONDS = 60 / TEMPO / 4;
const STEPS_PER_BEAT = 4;
const STEPS_PER_BAR = 16;

const timelineOf = (page: Page) => page.getByRole('region', { name: 'Arrangement timeline' });
const playheadStep = (page: Page) =>
    page.getByTestId('arrangement-playhead').evaluate((el) => Number((el as HTMLElement).dataset.step ?? -1));

async function audioClips(page: Page): Promise<AudioClip[]> {
    const arrangement = await page.evaluate(() =>
        (window as unknown as { __HYPHON_E2E__: { getArrangement(): Arrangement } }).__HYPHON_E2E__.getArrangement());
    return arrangement.clips.filter((c): c is AudioClip => c.kind === 'audio');
}

const pressRec = (page: Page) =>
    page.getByRole('button', { name: 'Toggle Recording' }).evaluate((el) => (el as HTMLElement).click());

async function stopPlayback(page: Page): Promise<void> {
    await page.getByRole('button', { name: 'Stop Playback' }).evaluate((el) => (el as HTMLElement).click());
    await expect(page.getByRole('button', { name: 'Start Playback', exact: true })).toBeVisible();
}

/** Boot, add an audio track and arm it. */
async function armTrack(page: Page) {
    await installLoopbackInput(page);
    await initializeHyphonAudio(page);
    await page.getByRole('button', { name: 'Toggle Arrangement' }).click();
    const timeline = timelineOf(page);
    await timeline.getByRole('button', { name: 'Add an audio track' }).click();
    await timeline.getByRole('button', { name: 'Arm Audio 1 for recording' }).click();
    await expect(timeline.getByText('Armed · Audio 1')).toBeVisible();
    return timeline;
}

/** Calibrate through the Engine HUD. It redraws on a timer, so its buttons are clicked within one task. */
async function calibrate(page: Page): Promise<void> {
    const click = (id: string) => page.evaluate((i) => document.getElementById(i)?.click(), id);
    await page.keyboard.press('Control+Shift+E');
    await page.waitForSelector('#hud-input-grant');
    await click('hud-input-grant');
    await expect(page.getByTestId('hud-recording-latency')).toBeVisible();
    await click('hud-latency-calibrate');
    await expect(page.getByText('Exact for as long as the track stays armed')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('hud-recording-latency')).toHaveText(/^\d+\.\d ms$/);
    await page.keyboard.press('Control+Shift+E');
}

/**
 * Where the metronome's click (`metronome.ts`) is, in frames from `expected`, and
 * how much of the sound there is the click (1: all of it). The place goes by the
 * plain correlation: a decaying tone moved by whole periods keeps its shape, so a
 * normalised one is as happy a few periods late.
 */
function findClick(samples: Float32Array, expected: number, hz: number, sampleRate: number) {
    const click = Float32Array.from({ length: Math.round(0.03 * sampleRate) }, (_, i) =>
        Math.sin(2 * Math.PI * hz * i / sampleRate) * Math.exp(-i / sampleRate / 0.006));
    const reach = Math.round(0.03 * sampleRate);
    let best = { off: 0, sum: 0, match: 0 };
    for (let off = -reach; off <= reach; off++) {
        let sum = 0;
        let energy = 0;
        for (let i = 0; i < click.length; i++) {
            const v = samples[expected + off + i] ?? 0;
            sum += v * click[i];
            energy += v * v;
        }
        if (sum > best.sum) best = { off, sum, match: sum / (Math.hypot(...click) * Math.sqrt(energy)) };
    }
    return best;
}

/** One file of a store-only ZIP (`zipStore.ts`). */
function fileInZip(zip: Buffer, name: string): Uint8Array {
    for (let at = 0; at + 30 < zip.length && zip.readUInt32LE(at) === 0x04034b50;) {
        const size = zip.readUInt32LE(at + 18);
        const nameLength = zip.readUInt16LE(at + 26);
        const data = at + 30 + nameLength + zip.readUInt16LE(at + 28);
        if (zip.toString('utf8', at + 30, at + 30 + nameLength).endsWith(name)) return Uint8Array.from(zip.subarray(data, data + size));
        at = data + size;
    }
    throw new Error(`no ${name} in the ZIP`);
}

test('the click finder is exact to the frame', () => {
    for (const hz of [1175, 1760]) {
        for (const shift of [-441, -37, 0, 1, 113]) {
            const samples = new Float32Array(8000);
            for (let i = 0; i < 1764; i++) samples[3000 + shift + i] = 0.3 * Math.sin(2 * Math.PI * hz * i / 44100) * Math.exp(-i / 44100 / 0.006);
            expect(findClick(samples, 3000, hz, 44100).off).toBe(shift);
        }
    }
});

test('8 bars of clicks recorded through a loopback sit on the grid within 1 ms', async ({ page }) => {
    test.setTimeout(120_000);
    const timeline = await armTrack(page);
    await calibrate(page);

    await pressRec(page);
    // One bar of count-in, and nothing is on the timeline yet.
    await expect(timeline.getByText('Waiting for the bar… · Audio 1')).toBeVisible();
    await expect(page.getByTestId('recording-region')).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => playheadStep(page), { timeout: 30_000, intervals: [100] }).toBeGreaterThanOrEqual(8 * STEPS_PER_BAR);
    await pressRec(page);
    await expect(timeline.getByText('Armed · Audio 1')).toBeVisible({ timeout: 15_000 });

    const [clip, ...others] = await audioClips(page);
    expect(others).toHaveLength(0);
    expect(clip.startStep).toBe(0);
    expect(clip.lengthSteps).toBeGreaterThanOrEqual(8 * STEPS_PER_BAR);

    const { sampleRate, samples } = await readMedia(page, clip.mediaId);
    const found = Array.from({ length: 8 * STEPS_PER_BAR / STEPS_PER_BEAT }, (_, beat) => {
        const frame = (clip.offsetFrames ?? 0) + Math.round(beat * STEPS_PER_BEAT * STEP_SECONDS * sampleRate);
        return findClick(samples, frame, beat % 4 === 0 ? 1760 : 1175, sampleRate);
    });
    const offMs = found.map(({ off }) => off / sampleRate * 1000);
    test.info().annotations.push({ type: 'click offsets (ms)', description: offMs.map((ms) => ms.toFixed(3)).join(' ') });
    expect(Math.min(...found.map(({ match }) => match))).toBeGreaterThan(0.9);
    expect(Math.max(...offMs.map(Math.abs))).toBeLessThanOrEqual(1);
});

test('three loop passes make three lanes, and their comp exports as it plays', async ({ page }) => {
    test.setTimeout(150_000);
    const timeline = await armTrack(page);
    await playIntoLoopback(page);

    // A loop of one bar: the default four, shortened from the keyboard.
    const range = timeline.getByRole('group', { name: 'Loop and punch range' });
    await range.getByRole('button', { name: 'LOOP' }).click();
    const end = timeline.getByRole('slider', { name: 'Range end' });
    for (let i = 0; i < 12; i++) await end.press('ArrowLeft');
    await expect(end).toHaveAttribute('aria-valuenow', String(STEPS_PER_BAR));

    // Stop as the fourth round begins: its stub is not a take.
    await page.evaluate(() => {
        const watch = new MutationObserver(() => {
            if (document.querySelector('[data-testid="recording-region"]')?.textContent !== 'TAKE 4') return;
            watch.disconnect();
            document.querySelector<HTMLElement>('[aria-label="Toggle Recording"]')?.click();
        });
        watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await pressRec(page);
    await expect(timeline.locator('[data-take-id]')).toHaveCount(3, { timeout: 30_000 });
    await expect(timeline.locator('[data-take-lane]')).toHaveCount(3);
    await expect(timeline.getByText('Armed · Audio 1')).toBeVisible();
    // REC ended the recording; the song plays on until STOP.
    await stopPlayback(page);

    // Beat 2 from take 1, beat 3 from take 2, the rest from take 3.
    const swipe = async (take: number, from: number, to: number) => {
        const lane = timeline.getByRole('button', { name: new RegExp(`^Audio 1, Take ${take}\\.`) });
        await lane.scrollIntoViewIfNeeded();
        const box = (await lane.boundingBox())!;
        await page.mouse.move(box.x + box.width * from, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width * to, box.y + box.height / 2, { steps: 4 });
        await page.mouse.up();
    };
    const spans = () => timeline.locator('[data-take-id]').evaluateAll((lanes) => lanes.map((lane) =>
        [...lane.querySelectorAll('[data-comp-span]')].map((s) => s.getAttribute('data-comp-span')).join(' ')));
    expect(await spans()).toEqual(['', '', '0-16']);
    await swipe(1, 0.28, 0.47);
    // Edits of one kind within half a second are one undo step, as everywhere in the app.
    await page.waitForTimeout(700);
    await swipe(2, 0.53, 0.72);
    expect(await spans()).toEqual(['4-8', '8-12', '0-4 12-16']);
    await page.getByRole('button', { name: /^Undo/ }).first().click();
    await expect.poll(spans).toEqual(['4-8', '', '0-4 8-16']);
    await page.getByRole('button', { name: /^Redo/ }).first().click();
    await expect.poll(spans).toEqual(['4-8', '8-12', '0-4 12-16']);
    const [clip] = await audioClips(page);
    expect(clip.takes).toHaveLength(3);
    if (process.env.HYPHON_E2E_SHOT) await timeline.screenshot({ path: process.env.HYPHON_E2E_SHOT });

    // Live: the clip node's own output.
    await range.getByRole('button', { name: 'OFF' }).click();
    const song = timeline.getByRole('button', { name: 'Play the arrangement' });
    if ((await song.getAttribute('aria-pressed')) !== 'true') await song.click();
    await captureWorkletOutput(page, 'audio-clip-processor');
    await startPlaybackAndAwaitClock(page);
    await expect.poll(() => playheadStep(page), { timeout: 15_000, intervals: [100] }).toBeGreaterThanOrEqual(STEPS_PER_BAR + 4);
    await stopPlayback(page);

    // Exported: the track's stem.
    await page.getByRole('button', { name: 'Export dry stems as ZIP' }).evaluate((el) => (el as HTMLElement).click());
    const dialog = page.getByRole('dialog', { name: 'EXPORT STEMS' });
    await dialog.getByLabel('Bit depth').selectOption('24');
    await dialog.getByLabel(/^Bounce master through the live patch/).uncheck();
    const download = page.waitForEvent('download', { timeout: 90_000 });
    await dialog.getByRole('button', { name: 'Download ZIP' }).click();
    const wav = parseWav(fileInZip(readFileSync(await (await download).path()), 'audio-1.wav'));
    const stem = wav.channels[0];
    const frames = Math.round(STEPS_PER_BAR * STEP_SECONDS * wav.sampleRate);
    const live = await takeCapture(page, frames);
    expect(Math.max(...live.subarray(0, 4096).map(Math.abs))).toBeGreaterThan(0.05);

    // The first sample that is not silent may round to nothing in 24 bits: line them up around it.
    const from = stem.findIndex((v) => v !== 0);
    const worst = Math.min(...Array.from({ length: 9 }, (_, i) => {
        const shift = from + i - 4;
        let max = 0;
        for (let n = 8; n < frames - 8; n++) max = Math.max(max, Math.abs(live[n] - (stem[n + shift] ?? 0)));
        return max;
    }));
    test.info().annotations.push({ type: 'live vs stem', description: `largest difference ${worst}` });
    // Half a step of the 24-bit file, and the writer's own scaling.
    expect(worst).toBeLessThan(2 ** -22);
});
