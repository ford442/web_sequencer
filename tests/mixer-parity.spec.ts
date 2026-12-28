import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';
import { build, type Rollup } from 'vite';
import type { MixerParity } from './fixtures/mixer-parity';

/**
 * The mixer (#1796) in a real Web Audio engine: a song that does not use it
 * plays the same samples as a patch without one, and a strip sounds the same
 * live and in an export. The code under test is bundled from `src/`, because
 * these are claims about samples and the app has no way to read them back.
 *
 * Chromium only: it is one renderer's arithmetic that is compared with itself.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let bundle = '';

test.beforeAll(async () => {
  const result = await build({
    configFile: false,
    root: ROOT,
    logLevel: 'error',
    publicDir: false,
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    resolve: { alias: { '@': path.join(ROOT, 'src') } },
    plugins: [{
      // The optional openrb-338 asset (scripts/openrb338-flavour.mjs); no voice is started here.
      name: 'no-openrb338',
      resolveId: (id) => (id === 'virtual:hyphon-openrb338-wasm' ? `\0${id}` : null),
      load: (id) => (id === '\0virtual:hyphon-openrb338-wasm' ? 'export default null;' : null),
    }],
    build: {
      write: false,
      minify: false,
      target: 'esnext',
      lib: { entry: path.join(ROOT, 'tests/fixtures/mixer-parity.ts'), formats: ['iife'], name: 'mixerParityBundle' },
    },
  });
  const { output } = (Array.isArray(result) ? result[0] : result) as Rollup.RollupOutput;
  bundle = output.find((chunk) => chunk.type === 'chunk')!.code;
});

type ParityWindow = Window & { mixerParity: MixerParity };

async function openHarness(page: Page): Promise<void> {
  await page.goto('about:blank');
  await page.addScriptTag({ content: bundle });
}

test.beforeEach(async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'compares one Web Audio implementation with itself');
  await openHarness(page);
});

/** -120 dBFS: rounding, where the two routes sum in a different order. */
const ROUNDING = 1e-6;

test('a song that never touched the mixer plays sample for sample as without one', async ({ page }) => {
  const results = await page.evaluate(() => (window as unknown as ParityWindow).mixerParity.neutralAgainstNoMixer());
  expect(results).toHaveLength(5);
  for (const { diff, peak } of results) {
    expect(peak).toBeGreaterThan(0.01);
    expect(diff).toBe(0);
  }
});

test('a mixer edited and undone plays sample for sample as without one', async ({ page }) => {
  const results = await page.evaluate(() => (window as unknown as ParityWindow).mixerParity.undoneAgainstNoMixer());
  expect(results).toHaveLength(5);
  for (const { diff, settled, peak } of results) {
    expect(peak).toBeGreaterThan(0.01);
    expect(settled).toBe(0);
    expect(diff).toBeLessThan(1e-4);
  }
  // The FX buses: exact from the first sample.
  expect(results[0].diff).toBe(0);
});

for (const automated of [false, true]) {
  test(`fader, pan, EQ and sends match the export${automated ? ', with lanes moving them' : ''}`, async ({ page }) => {
    const result = await page.evaluate(
      (lanes) => (window as unknown as ParityWindow).mixerParity.liveAgainstBounce(lanes), automated,
    );
    // The strip does something, and both routes do the same thing.
    expect(result.effect).toBeGreaterThan(0.01);
    expect(result.diff).toBeLessThan(ROUNDING);
  });
}

test('the kick and the hats are equalised apart', async ({ page }) => {
  const [flat, boosted] = await page.evaluate(async () => {
    const { drumLevels } = (window as unknown as ParityWindow).mixerParity;
    return [await drumLevels('kick', {}, 50), await drumLevels('kick', { eq: { lowGain: 9, lowFreq: 120 } }, 50)];
  });
  expect(boosted.kick - flat.kick).toBeGreaterThan(8);
  expect(boosted.closedHat - flat.closedHat).toBeCloseTo(0, 4);
});
