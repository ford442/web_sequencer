/**
 * Audio glitches with STAGE closed and open (docs/PERFORMANCE_BUDGET.md#stage).
 *
 *   pnpm run build && pnpm run preview      # in one terminal
 *   pnpm run perf:stage                     # in another, with nothing else running
 *
 *   --seconds=60  --pairs=2  --headless  --url=http://localhost:4173/  --quality=auto|high|low
 *   --software    use Chromium's software WebGPU adapter
 *   --modulators  8 LFOs with 4 destinations each play (docs/automation.md, "Modulators")
 *
 * It plays the default pattern and reads `AudioContext.playbackStats` (Chrome):
 * the browser's own count of moments the audio device ran dry.
 */
import { chromium } from '@playwright/test';

const flag = (name, fallback) => {
    const arg = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    return arg === undefined ? fallback : arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : true;
};
const seconds = Number(flag('seconds', 60));
const pairs = Number(flag('pairs', 2));
const quality = String(flag('quality', 'auto'));
const software = ['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-angle=swiftshader'];

/** Every source the MOD panel takes, each with every destination it takes: 32 parameters over the three synths and the strips. */
async function addModulators(page) {
    const synth = (target) => ['filterCutoff', 'filterResonance', 'decay', 'envMod'].map((parameter) => `${target}:${parameter}`);
    const strips = (targets) => targets.flatMap((target) => [`${target}:mixGain`, `${target}:mixPan`]);
    const destinations = [
        ...['synthA', 'synthB', 'bass2'].flatMap(synth),
        ...['synthA', 'synthB', 'bass2'].flatMap((target) => [`${target}:volume`, `${target}:drive`]),
        ...strips(['kick', 'snare', 'closedHat', 'openHat', 'sampler', 'synthA']), 'synthB:mixPan', 'bass2:mixPan',
    ];
    await page.getByRole('button', { name: 'Toggle Modulators' }).click({ timeout: 120_000 });
    for (let i = 0; i < 8; i++) {
        await page.getByRole('button', { name: 'Add LFO' }).click();
        for (const destination of destinations.slice(i * 4, i * 4 + 4)) {
            await page.getByRole('combobox', { name: `Add a destination to ${i + 1} LFO` }).selectOption(destination);
        }
    }
    const count = await page.getByTestId(/^mod-destination-/).count();
    if (count !== 32) throw new Error(`expected 32 destinations, the panel has ${count}`);
    await page.getByRole('button', { name: 'Close the modulators' }).click();
}

const browser = await chromium.launch({
    headless: Boolean(flag('headless', false)),
    args: ['--autoplay-policy=no-user-gesture-required', ...(flag('software', false) ? software : [])],
});
try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.addInitScript((q) => {
        localStorage.setItem('hyphon.graphicsQuality', q);
        const Native = window.AudioContext;
        window.AudioContext = class extends Native {
            constructor(...args) {
                super(...args);
                window.__context = this;
            }
        };
    }, quality);
    await page.goto(new URL('?e2e=1&chassis=off', String(flag('url', 'http://localhost:4173/'))).href);
    await page.getByTestId('initialize-system').click({ timeout: 120_000 });
    if (flag('modulators', false)) await addModulators(page);
    await page.getByRole('button', { name: 'Start Playback', exact: true }).click({ timeout: 120_000 });
    // Starting up has underruns of its own.
    await page.waitForTimeout(5000);
    if (!(await page.evaluate(() => 'playbackStats' in window.__context))) throw new Error('this browser has no AudioContext.playbackStats');

    await page.evaluate(() => {
        window.__frames = 0;
        const count = () => {
            window.__frames++;
            requestAnimationFrame(count);
        };
        count();
    });
    const read = () => page.evaluate(() => {
        const { underrunEvents, underrunDuration } = window.__context.playbackStats.toJSON();
        return { underrunEvents, underrunDuration, frames: window.__frames, at: performance.now() };
    });
    const rows = [];
    // Every other pair the other way round, so a drift over time favours neither.
    const order = Array.from({ length: pairs }, (_, i) => (i % 2 ? ['open', 'closed'] : ['closed', 'open'])).flat();
    for (const stage of order) {
        const before = await read();
        if (stage === 'open') await page.getByRole('button', { name: 'Open STAGE' }).click();
        await page.waitForTimeout(seconds * 1000);
        const after = await read();
        const status = stage === 'open' ? await page.getByTestId('stage').getByRole('status').textContent().catch(() => '') : '';
        if (stage === 'open') {
            await page.keyboard.press('Escape');
            await page.waitForTimeout(1000);
        }
        rows.push({
            stage,
            seconds: Math.round((after.at - before.at) / 1000),
            underruns: after.underrunEvents - before.underrunEvents,
            'lost ms': Math.round((after.underrunDuration - before.underrunDuration) * 1000),
            'page fps': Math.round((after.frames - before.frames) / ((after.at - before.at) / 1000)),
            drawn: stage === 'open' ? status || 'WebGPU' : '',
        });
    }
    console.table(rows);
} finally {
    await browser.close();
}
