/**
 * Regression test for the release-bundle gate's WASM export check.
 *
 * A dist/ whose hyphon_native.wasm is not the binary its glue was linked with
 * used to pass every release check and ship: the worklets then instantiated the
 * module fine and found neither open303_* nor prophecy_* on it, silently
 * degrading the 303 and Prophecy engines to their JS fallbacks in production.
 *
 * The gate is only worth having if it fails on that bundle, so this builds
 * fixture dist/ directories (hermetic — hand-encoded WASM, no build artifacts)
 * and runs the real script against them via HYPHON_DIST_DIR.
 */

import { describe, expect, it, afterEach } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    MANIFEST,
    NATIVE_BUDGET,
    ROOT,
    WORKLETS,
    cleanupDistFixtures,
    makeDist,
    runCheck,
    workletChunkName,
} from '../test/helpers/releaseDistFixture';

afterEach(cleanupDistFixtures);

describe('check-release-dist WASM export gate', () => {
    it('passes a bundle whose binary carries every required export', () => {
        const result = runCheck(makeDist());
        expect(result.output).toContain('resolved in the binary');
        expect(result.status).toBe(0);
    });

    it('fails a bundle that never vendored the Pyodide runtime', () => {
        const result = runCheck(makeDist({ pyodide: false }));
        expect(result.status).not.toBe(0);
        expect(result.output).toContain('vendor:pyodide');
    });

    it('fails a bundle without the third-party notices (macro engine MIT code)', () => {
        const result = runCheck(makeDist({ notices: false }));
        expect(result.status).not.toBe(0);
        expect(result.output).toContain('THIRD_PARTY_NOTICES.md');
    });

    it('fails the bundle that shipped: glue and map agree, binary has neither API', () => {
        // The production failure — a .wasm from a different link, whose exports
        // are minified, alongside a glue/map pair that agree with each other.
        const result = runCheck(makeDist({ wasmExports: ['a', 'b', 'c', 'malloc', 'free'] }));

        expect(result.status).toBe(1);
        expect(result.output).toContain('open303_create');
        expect(result.output).toContain('prophecy_create');
        // The actual export names must be in the failure, or the map is unfixable.
        expect(result.output).toMatch(/Actual exports \(\d+\)/);
    });

    it('names the missing export when only Prophecy is absent', () => {
        const withoutProphecy = MANIFEST.required.filter((n) => !n.startsWith('prophecy_'));
        const result = runCheck(makeDist({ wasmExports: withoutProphecy }));

        expect(result.status).toBe(1);
        const missingLine = result.output
            .split('\n')
            .find((line) => line.includes('required export(s):'));
        expect(missingLine).toContain('prophecy_render');
        // Present exports belong in the "Actual exports" preview, not the missing list.
        expect(missingLine).not.toContain('open303_process');
    });

    it('accepts minified exports when the map resolves them', () => {
        const minified = Object.fromEntries(
            MANIFEST.required.map((name, i) => [name, `m${i}`]),
        );
        const result = runCheck(
            makeDist({ exportMap: minified, wasmExports: Object.values(minified) }),
        );

        expect(result.output).toContain('resolved in the binary');
        expect(result.status).toBe(0);
    });

    it('rejects a map naming symbols the binary does not export', () => {
        // Bare names still resolve, so the API works — but the map is stale and
        // the next rename would go unnoticed.
        const stale = Object.fromEntries(MANIFEST.required.map((name) => [name, `stale_${name}`]));
        const result = runCheck(makeDist({ exportMap: stale, wasmExports: MANIFEST.required }));

        expect(result.status).toBe(1);
        expect(result.output).toContain('absent from dist/hyphon_native.wasm');
    });

    it('checks the single-threaded profile too', () => {
        const result = runCheck(makeDist());
        expect(result.output).toContain('hyphon_native.st.wasm: ');
        expect(result.status).toBe(0);
    });

    it('rejects a single-threaded binary that imports shared memory', () => {
        const result = runCheck(makeDist({ stMemory: 'shared' }));

        expect(result.status).toBe(1);
        expect(result.output).toContain('hyphon_native.st.wasm is not a single-threaded build');
    });

    it.each(['jc303-single.wasm', 'jc303-threaded-worklet.js', 'jc303.js', 'jc303_worklet.js'])(
        'rejects a retired standalone JC-303 artifact (%s)',
        (file) => {
            const result = runCheck(makeDist({ extraRootFiles: { [file]: '' } }));

            expect(result.status).toBe(1);
            expect(result.output).toContain('retired standalone JC-303 artifacts');
            expect(result.output).toContain(file);
        },
    );

    it('keeps the JC-303 UI art (osc/jc303.webp)', () => {
        // Only the JC-303 gate is under test: a lone dist/osc/ entry trips the
        // panel-art check for the other engines, so the exit status is not asserted.
        const result = runCheck(makeDist({ extraRootFiles: { 'osc/jc303.webp': '' } }));

        expect(result.output).not.toContain('retired standalone JC-303');
    });

    it('requires the offline mix bus to ship (#1341)', () => {
        const result = runCheck(makeDist({ mixBus: null }));

        expect(result.status).toBe(1);
        expect(result.output).toContain('dist/mix_bus.wasm is missing');
    });

    it('requires the rust-* oscillator module to ship (#1664)', () => {
        const result = runCheck(makeDist({ rustOsc: null }));

        expect(result.status).toBe(1);
        expect(result.output).toContain('dist/rust_osc.wasm is missing');
    });

    it.each([
        ['growable-memory', 'memory can grow'],
        ['scalar-only', 'v128 render / filter / distortion path was not compiled in'],
    ] as const)('rejects a rust_osc.wasm with %s', (variant, message) => {
        const result = runCheck(makeDist({ rustOsc: variant }));

        expect(result.status).toBe(1);
        expect(result.output).toContain(message);
    });

    it('requires the cpp-* oscillator module to ship (#1665)', () => {
        const result = runCheck(makeDist({ cppOsc: null }));

        expect(result.status).toBe(1);
        expect(result.output).toContain('dist/cpp_osc.wasm is missing');
    });

    it('requires the scalar twin to ship, and each build to be what its name says (#1667)', () => {
        const missing = runCheck(makeDist({ cppOscScalar: null }));
        expect(missing.status).toBe(1);
        expect(missing.output).toContain('dist/cpp_osc_scalar.wasm is missing');

        const scalarAsSimd = runCheck(makeDist({ cppOscBuild: 'scalar' }));
        expect(scalarAsSimd.status).toBe(1);
        expect(scalarAsSimd.output).toContain('dist/cpp_osc.wasm is not a valid C++ oscillator (simd build)');
        expect(scalarAsSimd.output).toContain('module uses no v128');

        const simdAsScalar = runCheck(makeDist({ cppOscScalarBuild: 'simd' }));
        expect(simdAsScalar.status).toBe(1);
        expect(simdAsScalar.output).toContain('dist/cpp_osc_scalar.wasm is not a valid C++ oscillator (scalar build)');
        expect(simdAsScalar.output).toContain('module uses v128');
    });

    it.each([
        ['growable-memory', 'memory can grow'],
        ['wrong-abi', 'ABI version 1'],
        ['missing-render', 'missing exports: cosc_render'],
        // The C++ filter (#1673) ships in the same module: a build without it fails the release.
        ['missing-filter', 'missing exports: cflt_process'],
        // So does the C++ distortion (#1663).
        ['missing-distortion', 'missing exports: cdst_process'],
    ] as const)('rejects a cpp_osc.wasm with %s', (variant, message) => {
        const result = runCheck(makeDist({ cppOsc: variant }));

        expect(result.status).toBe(1);
        expect(result.output).toContain(message);
    });

    it('requires the dwgs-* oscillator module to ship (#1666)', () => {
        const result = runCheck(makeDist({ dwgsOsc: null }));

        expect(result.status).toBe(1);
        expect(result.output).toContain('dist/dwgs_osc.wasm is missing');
    });

    it.each([
        ['growable-memory', 'memory can grow'],
        ['simd', 'module uses v128'],
        ['wrong-abi', 'ABI version 2'],
        ['wrong-wave-count', 'dwgs_wave_count() is 16'],
        ['missing-render', 'missing exports: dwgs_render'],
        // The DWGS filter (#1674) ships in the same module: a build without it fails the release.
        ['missing-filter', 'missing exports: dflt_process'],
        // So does the DWGS distortion (#1663).
        ['missing-distortion', 'missing exports: ddst_process'],
        ['silent', 'wave 0 rendered silence'],
    ] as const)('rejects a dwgs_osc.wasm with %s', (variant, message) => {
        const result = runCheck(makeDist({ dwgsOsc: variant }));

        expect(result.status).toBe(1);
        expect(result.output).toContain(message);
    });

    it('budgets the voice module binaries (dist-budget.json#native)', () => {
        const result = runCheck(makeDist({ pthreadPadding: NATIVE_BUDGET['hyphon_native.wasm'] + 1 }));

        expect(result.status).toBe(1);
        expect(result.output).toMatch(/hyphon_native\.wasm is [\d,]+ B, over budget/);
    });

    it('rejects sample audio inside dist/assets, which the JS/CSS rows would silently count (#1622)', () => {
        const result = runCheck(makeDist({ extraRootFiles: { 'assets/vowels/ah.wav': 'RIFF' } }));

        expect(result.status).toBe(1);
        expect(result.output).toContain('dist/assets/ contains sample audio (assets/vowels/ah.wav)');
        expect(result.output).toContain('public/samples/');
    });

    it('allows sample audio outside dist/assets', () => {
        const result = runCheck(makeDist({ extraRootFiles: { 'samples/vowels/ah.wav': 'RIFF' } }));

        expect(result.output).not.toContain('contains sample audio');
    });

    it('rejects a pthread binary that still links embind', () => {
        const result = runCheck(makeDist({ pthreadMarker: '_embind_register_function' }));

        expect(result.status).toBe(1);
        expect(result.output).toContain('dist/hyphon_native.wasm links a runtime it has no caller for');
        expect(result.output).toContain('embind is linked');
    });

    it('rejects a mix bus whose memory could grow', () => {
        const result = runCheck(makeDist({ mixBus: 'growable-memory' }));

        expect(result.status).toBe(1);
        expect(result.output).toContain('dist/mix_bus.wasm is not a valid mix bus');
        expect(result.output).toContain('memory can grow');
    });
});

describe.each([
    { label: 'agent hook chunk', row: 'agentHookChunkMaxBytes', file: 'AgentBridge-QwErTy12.js' },
    { label: 'collab webrtc chunk', row: 'collabWebrtcChunkMaxBytes', file: 'openRoom-QwErTy12.js' },
    { label: 'stage chunk', row: 'stageChunkMaxBytes', file: 'StageRoot-QwErTy12.js' },
    { label: 'set chunk', row: 'setChunkMaxBytes', file: 'SetPanel-QwErTy12.js' },
] as const)('check-release-dist $label', ({ label, row, file }) => {
    const BUDGET = (JSON.parse(readFileSync(join(ROOT, 'dist-budget.json'), 'utf8')) as {
        compressed: Record<typeof row, number>;
    }).compressed[row];
    /** Pseudo-random text: brotli can only take it to ~0.8 of its length, so 2× the row is over it. */
    const incompressible = (bytes: number) => {
        let x = 0x9e3779b9;
        let out = '';
        while (out.length < bytes) {
            x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
            out += String.fromCharCode(0x21 + ((x >>> 0) % 90));
        }
        return `const blob = ${JSON.stringify(out)};\nexport { blob };\n`;
    };

    it('passes a lazy chunk within its row', () => {
        const { status, output } = runCheck(makeDist({ extraAssets: { [file]: 'export const api = 1;\n' } }));
        expect(output).toMatch(new RegExp(`${label} +[\\d,]+ B / +[\\d,]+ B {2}assets/${file}\n`));
        expect(status).toBe(0);
    });

    it(`fails one over dist-budget.json#compressed.${row}`, () => {
        const { status, output } = runCheck(makeDist({ extraAssets: { [file]: incompressible(BUDGET * 2) } }));
        expect(status).toBe(1);
        expect(output).toMatch(new RegExp(`${label} \\(assets/${file}\\) is [\\d,]+ B brotli, over budget`));
    });

    it('fails when the entry imports it statically', () => {
        const dir = makeDist({
            extraAssets: {
                [file]: 'export const api = 1;\n',
                'main-AbCd1234.js': `import"./${file}";\nconst app = 1;\n`,
            },
            extraRootFiles: { 'index.html': '<script type="module" crossorigin src="./assets/main-AbCd1234.js"></script>' },
        });
        const { status, output } = runCheck(dir);
        expect(status).toBe(1);
        expect(output).toContain(`${label} (assets/${file}) is reachable from the entry chunk by static import`);
    });
});

describe('check-release-dist worklet classification (#1468)', () => {
    it('does not treat a chunk that carries an inline worklet source string as a worklet', () => {
        // src/agent/liveCapture.ts loads its recorder from a Blob URL: the source
        // is a string, so the AgentBridge UI chunk contains `registerProcessor(`
        // and an `export`, and is not an AudioWorklet chunk.
        const dir = makeDist({
            extraAssets: {
                'AgentBridge-QwErTy12.js':
                    'const SRC = `class R extends AudioWorkletProcessor {}\nregisterProcessor(\'hyphon-agent-recorder\', R);`;\n' +
                    'export { SRC as RECORDER_SOURCE };\n',
            },
        });
        const { status, output } = runCheck(dir);
        expect(output).toContain(`${WORKLETS.length} worklet chunk(s) are self-contained`);
        expect(status).toBe(0);
    });

    it('fails a real worklet chunk that keeps a runtime import', () => {
        const dir = makeDist({ workletSuffix: { 'clock-processor': 'import"./shared-ZxCvBnM1.js";\n' } });
        const { status, output } = runCheck(dir);
        expect(status).toBe(1);
        expect(output).toContain('contain runtime import/export');
        expect(output).toContain(workletChunkName('clock-processor'));
    });

    it('fails a real worklet chunk that keeps a runtime export', () => {
        const dir = makeDist({ workletSuffix: { RubberBandProcessor: 'export{RubberBandProcessor as default};\n' } });
        const { status, output } = runCheck(dir);
        expect(status).toBe(1);
        expect(output).toContain(workletChunkName('RubberBandProcessor'));
    });

    it('skips the ?worker&url pointer module that shares a worklet\'s name', () => {
        // import('…clock-processor.ts?worker&url') emits clock-processor-<hash>.js
        // holding only `new URL(<real chunk>, import.meta.url).href`.
        const dir = makeDist({
            extraAssets: {
                'clock-processor-ZyXwVu98.js':
                    `var e=new URL(\`${workletChunkName('clock-processor')}\`,import.meta.url).href;export{e as default};\n`,
            },
        });
        const { status, output } = runCheck(dir);
        expect(output).toContain(`${WORKLETS.length} worklet chunk(s) are self-contained`);
        expect(status).toBe(0);
    });

    it('fails when a worklet entry was inlined into a shared chunk', () => {
        const dir = makeDist({ omitWorklets: ['sustain-processor'] });
        const { status, output } = runCheck(dir);
        expect(status).toBe(1);
        expect(output).toContain('not registered by any worklet entry chunk');
        expect(output).toContain('sustain-processor');
    });

    // The master-bus PCF (#1554) and the openrb low-pass mode (#1561): a bundle
    // without their chunks plays the mix with the master PCF lanes silent.
    it.each(['pcf-processor', 'openrb-lowpass-processor'])('fails a bundle whose %s chunk is missing', (worklet) => {
        const dir = makeDist({ omitWorklets: [worklet] });
        const { status, output } = runCheck(dir);
        expect(status).toBe(1);
        expect(output).toContain('not registered by any worklet entry chunk');
        expect(output).toContain(worklet);
    });

    it('fails an inlined PCF worklet even when the chunk count still adds up', () => {
        // An unrelated extra worklet entry keeps the count at the list length,
        // so only the per-name check can see the PCF went into a shared chunk.
        const dir = makeDist({
            omitWorklets: ['pcf-processor'],
            extraAssets: { [workletChunkName('openrb-lowpass-processor', 'ZzYyXx99')]: "registerProcessor('spare', class {});\n" },
        });
        const { status, output } = runCheck(dir);
        expect(status).toBe(1);
        expect(output).toContain('not registered by any worklet entry chunk');
        expect(output).toContain('pcf-processor');
    });

    it('fails a worklet entry chunk that never registers a processor', () => {
        const dir = makeDist();
        writeFileSync(join(dir, 'assets', workletChunkName('clock-processor')), "const name = 'clock-processor';\n");
        const { status, output } = runCheck(dir);
        expect(status).toBe(1);
        expect(output).toContain('never call registerProcessor()');
        expect(output).toContain(workletChunkName('clock-processor'));
    });
});
