import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type { Arrangement, AudioClip } from '../src/types/song';
import { parseWav } from '../src/agent/audioMetrics';
import { initializeHyphonAudio } from './helpers/boot';
import { captureWorkletOutput, installLoopbackInput, readMedia, takeCapture } from './helpers/loopback';
import { startPlaybackAndAwaitClock } from './helpers/rbs-e2e';

/**
 * Freeze on a pattern lane, in the built app: the clip of a 303 lead with
 * slides, rests and a cutoff lane is the part's stem, the clip worklet plays
 * it, and one undo takes it away. A drum lane freezes to its stem as well.
 *
 * Chromium only: it compares what the worklet put out, which needs a running audio clock.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'reads the output of a live worklet');

const audioClips = (page: Page): Promise<AudioClip[]> => page.evaluate(() =>
    (window as unknown as { __HYPHON_E2E__: { getArrangement(): Arrangement } }).__HYPHON_E2E__.getArrangement()
        .clips.filter((c): c is AudioClip => c.kind === 'audio'));

/** A stem file is 24-bit PCM: it stops at full scale, where the frozen clip (float) goes on. */
const asPcm = (samples: Float32Array) => samples.map((v) => Math.max(-1, Math.min(1, v)));
const PCM_ERROR = 2 ** -22;

const worstGap = (a: Float32Array, b: Float32Array, from: number, to: number): number => {
    let worst = 0;
    for (let i = from; i < to; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
    return worst;
};

test('lanes freeze to their stems; the clip plays and undoes in one step', async ({ page }) => {
    test.setTimeout(150_000);
    await installLoopbackInput(page);
    await initializeHyphonAudio(page, { query: 'e2e=1&agent=1' });
    const song = readFileSync('test-fixtures/ai-song/rave-303-sketch.json', 'utf8');
    const [leadWav, kickWav] = await page.evaluate(async (json) => {
        const agent = window.__HYPHON_AGENT__!;
        await agent.importAISong(json);
        const { files } = await agent.renderMix({ stems: true, bitDepth: 24 });
        return ['partA', 'drums'].map((track) => files.find((f) => f.path === `stems/${track}.wav`)!.base64);
    }, song);
    const stemFile = (base64: string) => parseWav(Uint8Array.from(Buffer.from(base64, 'base64')));
    const stem = stemFile(leadWav);

    await page.getByRole('button', { name: 'Toggle Arrangement' }).click();
    const timeline = page.getByRole('region', { name: 'Arrangement timeline' });
    const play = timeline.getByRole('button', { name: 'Play the arrangement' });
    if ((await play.getAttribute('aria-pressed')) !== 'true') await play.click();
    expect(await audioClips(page)).toEqual([]);

    await timeline.getByRole('button', { name: 'Freeze LEAD to audio' }).click();
    await expect(timeline.getByRole('status')).toContainText('Froze LEAD to Audio 1', { timeout: 60_000 });
    await expect(timeline.getByRole('button', { name: /^Audio 1 audio clip, LEAD \(frozen\)/ })).toBeVisible();
    if (process.env.HYPHON_E2E_SHOT) await timeline.screenshot({ path: process.env.HYPHON_E2E_SHOT });
    const [clip, ...others] = await audioClips(page);
    expect(others).toHaveLength(0);
    expect(clip).toMatchObject({ track: 'audio-1', startStep: 0, lengthSteps: 32, offsetFrames: 0, warp: 'off' });

    const { sampleRate, samples } = await readMedia(page, clip.mediaId);
    expect(sampleRate).toBe(stem.sampleRate);
    expect(Math.abs(samples.length - stem.channels[0].length)).toBeLessThanOrEqual(1);
    expect(samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0)).toBeGreaterThan(0.01);
    const frames = Math.min(samples.length, stem.channels[0].length);
    expect(worstGap(asPcm(samples), stem.channels[0], 0, frames)).toBeLessThan(PCM_ERROR);

    // Live: what the clip worklet puts out over the first bar.
    await expect.poll(() => page.evaluate(() =>
        (window as unknown as { __LOOPBACK__: { nodes: Map<string, unknown> } }).__LOOPBACK__.nodes.has('audio-clip-processor'))).toBe(true);
    await captureWorkletOutput(page, 'audio-clip-processor');
    await startPlaybackAndAwaitClock(page);
    await page.waitForTimeout(2500);
    const bar = Math.floor(16 * 15 / 140 * sampleRate);
    const first = samples.findIndex((v) => v !== 0);
    const live = await takeCapture(page, bar);
    expect(worstGap(live, samples.subarray(first), 0, bar - first)).toBeLessThan(1e-6);
    await page.getByRole('button', { name: 'Stop Playback' }).evaluate((el) => (el as HTMLElement).click());

    await timeline.getByRole('button', { name: /^Undo/ }).click();
    await expect.poll(() => audioClips(page)).toEqual([]);
    await expect(timeline.getByRole('button', { name: 'Mute Audio 1' })).toHaveCount(0);

    // A drum lane too: the fixture's only drum is the kick, so `stems/drums.wav` is its stem.
    await timeline.getByRole('button', { name: 'Freeze KICK to audio' }).click();
    await expect(timeline.getByRole('status')).toContainText('Froze KICK to Audio 1', { timeout: 60_000 });
    const kick = await readMedia(page, (await audioClips(page))[0].mediaId);
    const kickStem = stemFile(kickWav).channels[0];
    expect(kick.samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0)).toBeGreaterThan(0.01);
    expect(worstGap(asPcm(kick.samples), kickStem, 0, Math.min(kick.samples.length, kickStem.length))).toBeLessThan(PCM_ERROR);
});
