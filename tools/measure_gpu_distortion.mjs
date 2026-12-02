#!/usr/bin/env node
/**
 * Measure the WebGPU distortion (#1663) on a real WebGPU adapter.
 *
 *   node tools/measure_gpu_distortion.mjs            # human-readable
 *   node tools/measure_gpu_distortion.mjs --json     # machine-readable
 *
 * Bundles the shipped `WebGpuDistortion` (the real WGSL, the real uniform layout,
 * the real readback) for the browser, runs it in headless Chromium and reports:
 *
 *   exactness  every one of the bank's 101 curves against its f64 mirror
 *              (`gpuDistortion.ts`)
 *   vs live    a note played through a real `TableDistortionNode` (a browser
 *              `WaveShaperNode` on the baked curve + the dry / wet gains) in an
 *              `OfflineAudioContext`, against the bounce's table kernel
 *              (`createTableDistortionKernel`) over the same samples — live == bounce
 *   timing     one bake (compile, dispatch, readback)
 *
 * Needs `playwright` (a dev dependency) and a Chromium with WebGPU. Headless Linux
 * has no GPU, so it runs on Chromium's SwiftShader adapter, a CPU emulation — the
 * timing is an upper bound. Set CHROMIUM_PATH to use a specific binary. The exit
 * code is 1 when any gate fails.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const json = process.argv.includes('--json');

/** Gates, as the largest absolute sample error (the tables are within ±1). */
export const GATES = {
    /**
     * Baked curve vs its f64 mirror (f32 on the GPU; measured ~3e-7 on SwiftShader). The
     * shader carries its own `sin`: the built-in's allowed error (2^-11) was ~2e-4 here.
     */
    mirrorAbs: 1e-5,
    /** A browser `WaveShaperNode` + gains vs the bounce's table kernel, same input. */
    liveAbs: 2e-4,
};

async function bundle() {
    const { build } = await import(pathToFileURL(require.resolve('vite')).href);
    const dir = mkdtempSync(join(tmpdir(), 'gpu-distortion-'));
    const entry = join(dir, 'entry.ts');
    const src = (p) => JSON.stringify(join(root, 'src', p));
    writeFileSync(
        entry,
        [
            `import { WebGpuOscillator } from ${src('engines/WebGpuOscillator')};`,
            `import { WebGpuDistortion } from ${src('engines/WebGpuDistortion')};`,
            `import * as gd from ${src('engines/backends/gpuDistortion')};`,
            `import { createTableDistortionKernel } from ${src('audio/offline/OfflineDistortionStage')};`,
            `(window as unknown as { GpuBench: unknown }).GpuBench = { WebGpuOscillator, WebGpuDistortion, gd, createTableDistortionKernel };`,
        ].join('\n'),
    );
    try {
        const out = await build({
            root,
            configFile: false,
            logLevel: 'error',
            resolve: { alias: { '@': join(root, 'src') } },
            define: { 'process.env.NODE_ENV': '"production"' },
            build: {
                write: false,
                minify: false,
                lib: { entry, formats: ['iife'], name: 'GpuBenchBundle', fileName: 'bench' },
            },
        });
        const outputs = Array.isArray(out) ? out.flatMap((o) => o.output) : out.output;
        const chunk = outputs.find((o) => o.type === 'chunk');
        if (!chunk) throw new Error('vite produced no chunk');
        return chunk.code;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/** Runs inside the page. Must not close over anything. */
async function measureInPage(gates) {
    const { WebGpuOscillator, WebGpuDistortion, gd, createTableDistortionKernel } = window.GpuBench;
    const report = { adapter: null, exactness: null, live: [], timing: null, failures: [] };
    const fail = (msg) => report.failures.push(msg);

    const adapter = await navigator.gpu.requestAdapter();
    report.adapter = adapter?.info ? `${adapter.info.vendor}/${adapter.info.architecture}` : 'unknown';

    const engine = new WebGpuOscillator();
    await engine.init();
    if (!engine.isSupported) {
        fail('WebGpuOscillator.init() did not produce a device');
        return report;
    }

    const distortion = new WebGpuDistortion(engine);
    const t0 = performance.now();
    const reason = await distortion.init();
    report.timing = { bakeMs: Math.round((performance.now() - t0) * 10) / 10 };
    if (reason) {
        fail(`bake failed: ${reason}`);
        return report;
    }

    // ── exactness: every baked curve vs its f64 mirror ──────────────────────
    let worst = 0;
    let worstCurve = 0;
    let worstIndex = 0;
    const perCurve = [];
    for (let c = 0; c < gd.GPU_DISTORTION_CURVE_COUNT; c++) {
        const got = distortion.curveAt(c);
        const want = gd.gpuDistortionCurve(gd.gpuDistortionDriveOf(c));
        let curveWorst = 0;
        for (let i = 0; i < want.length; i++) {
            const err = Math.abs(got[i] - want[i]);
            curveWorst = Math.max(curveWorst, err);
            if (err > worst) { worst = err; worstCurve = c; worstIndex = i; }
        }
        perCurve.push(curveWorst);
    }
    report.exactness = { curves: gd.GPU_DISTORTION_CURVE_COUNT, size: gd.GPU_DISTORTION_TABLE_SIZE, worstAbs: worst, worstCurve, worstIndex, perCurve };
    if (!(worst <= gates.mirrorAbs)) fail(`curve ${worstCurve} is ${worst} from its f64 mirror (gate ${gates.mirrorAbs})`);

    // ── live == bounce: a real WaveShaperNode vs the bounce's table kernel ──
    const SR = 48000;
    const N = 4800;
    const input = new Float32Array(N);
    for (let i = 0; i < N; i++) input[i] = 0.9 * Math.sin((2 * Math.PI * 440 * i) / SR) + 0.1 * Math.sin((2 * Math.PI * 3100 * i) / SR);
    for (const { drive, mix } of [{ drive: 0.4, mix: 1 }, { drive: 0.85, mix: 0.6 }, { drive: 0, mix: 1 }, { drive: 1, mix: 0.25 }]) {
        const ctx = new OfflineAudioContext(1, N, SR);
        const src = ctx.createBufferSource();
        const buf = ctx.createBuffer(1, N, SR);
        buf.getChannelData(0).set(input);
        src.buffer = buf;
        const node = distortion.acquire(ctx);
        if (!node) { fail('acquire returned null on an offline context'); break; }
        node.set(0, { drive, mix });
        src.connect(node.input);
        node.output.connect(ctx.destination);
        src.start(0);
        const live = (await ctx.startRendering()).getChannelData(0);

        const kernel = createTableDistortionKernel((d) => distortion.tableForDrive(d));
        kernel.configure(drive, mix);
        const bounced = new Float32Array(N);
        kernel.process(input, bounced, 0, N);

        let err = 0;
        let peak = 0;
        for (let i = 0; i < N; i++) { err = Math.max(err, Math.abs(live[i] - bounced[i])); peak = Math.max(peak, Math.abs(bounced[i])); }
        report.live.push({ drive, mix, worstAbs: err, peak });
        if (!(err <= gates.liveAbs)) fail(`live vs bounce at drive ${drive} mix ${mix}: ${err} (gate ${gates.liveAbs})`);
        if (!(peak > 0.1)) fail(`live render at drive ${drive} mix ${mix} is silent (peak ${peak})`);
    }
    return report;
}

function print(report) {
    console.log(`adapter: ${report.adapter}`);
    if (report.exactness) {
        const e = report.exactness;
        console.log(`exactness: ${e.curves} curves × ${e.size}, worst ${e.worstAbs.toExponential(2)} (curve ${e.worstCurve}, sample ${e.worstIndex})`);
    }
    for (const l of report.live) {
        console.log(`live vs bounce  drive ${String(l.drive).padEnd(4)} mix ${String(l.mix).padEnd(4)} worst ${l.worstAbs.toExponential(2)}  peak ${l.peak.toFixed(3)}`);
    }
    if (report.timing) console.log(`bake: ${report.timing.bakeMs} ms (compile + one dispatch + readback)`);
    console.log(report.failures.length ? `\nFAILED:\n  ${report.failures.join('\n  ')}` : '\nall gates passed');
}

async function main() {
    const code = await bundle();
    const { chromium } = require('@playwright/test');
    const browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH || undefined,
        args: [
            '--enable-unsafe-webgpu',
            '--use-webgpu-adapter=swiftshader',
            '--use-angle=swiftshader',
            '--ignore-gpu-blocklist',
            '--no-sandbox',
        ],
    });
    try {
        const page = await browser.newPage();
        // WebGPU needs a secure context; localhost is one.
        await page.route('http://localhost/**', (r) =>
            r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }));
        await page.goto('http://localhost/');
        page.on('pageerror', (e) => console.error('[page]', e.message));
        await page.addScriptTag({ content: code });
        const report = await page.evaluate(measureInPage, GATES);
        if (json) console.log(JSON.stringify(report, null, 2));
        else print(report);
        process.exitCode = report.failures.length ? 1 : 0;
    } finally {
        await browser.close();
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    await main();
}
