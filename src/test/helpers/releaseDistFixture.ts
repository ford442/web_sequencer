/**
 * Fixture dist/ bundles for scripts/check-release-dist.mjs (hermetic: hand-encoded
 * WASM, no build artifacts), and a runner that points the real script at one via
 * HYPHON_DIST_DIR. Shared by src/__tests__/checkReleaseDist*.test.ts.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mixBusWasmFixture, type MixBusFixtureVariant } from './mixBusWasmFixture';
import { rustOscWasmFixture, type RustOscFixtureVariant } from './rustOscWasmFixture';
import { cppOscWasmFixture, type CppOscFixtureBuild, type CppOscFixtureVariant } from './cppOscWasmFixture';
import { dwgsOscWasmFixture, type DwgsOscFixtureVariant } from './dwgsOscWasmFixture';


export const ROOT = resolve(__dirname, '../../..');
export const SCRIPT = join(ROOT, 'scripts', 'check-release-dist.mjs');

export const MANIFEST = JSON.parse(
    execFileSync('node', ['-p', "JSON.stringify(require('./emscripten/wasm_export_manifest.json'))"], {
        cwd: ROOT,
        encoding: 'utf8',
    }),
) as { required: string[] };

/** The real native rows, so the over-budget fixture tracks the budget. */
export const NATIVE_BUDGET = (JSON.parse(readFileSync(join(ROOT, 'dist-budget.json'), 'utf8')) as {
    native: Record<string, number>;
}).native;

/** Worklet processor names check-release-dist.mjs requires in the dist JS. */
export const WORKLETS = [
    'clock-processor',
    'open303-processor',
    'prophecy-processor',
    'macro-processor',
    'rust-osc-processor',
    'cpp-osc-processor',
    'dwgs-osc-processor',
    'wam-filter-processor',
    'wam-distortion-processor',
    'rust-filter-processor',
    'rust-distortion-processor',
    'cpp-filter-processor',
    'cpp-distortion-processor',
    'dwgs-filter-processor',
    'dwgs-distortion-processor',
    'drumkit-processor',
    'sustain-processor',
    'RubberBandProcessor',
    'master-loudness-processor',
    'pcf-processor',
    'openrb-lowpass-processor',
];

/**
 * The chunk stem Vite emits for each worklet entry (`<module>-<hash>.js`). The gate
 * classifies chunks by this name, so the fixture must use the real one: the
 * registered processor name is `RubberBandProcessor`, the module is rubberband-processor.
 */
const WORKLET_CHUNK_STEM: Record<string, string> = {
    'clock-processor': 'clock-processor',
    'open303-processor': 'open303-processor',
    'prophecy-processor': 'prophecy-processor',
    'macro-processor': 'macro-processor',
    'rust-osc-processor': 'rust-osc-processor',
    'cpp-osc-processor': 'cpp-osc-processor',
    'dwgs-osc-processor': 'dwgs-osc-processor',
    'wam-filter-processor': 'wam-filter-processor',
    'wam-distortion-processor': 'wam-distortion-processor',
    'rust-filter-processor': 'rust-filter-processor',
    'rust-distortion-processor': 'rust-distortion-processor',
    'cpp-filter-processor': 'cpp-filter-processor',
    'cpp-distortion-processor': 'cpp-distortion-processor',
    'dwgs-filter-processor': 'dwgs-filter-processor',
    'dwgs-distortion-processor': 'dwgs-distortion-processor',
    'drumkit-processor': 'drumkit-processor',
    'sustain-processor': 'sustain-processor',
    RubberBandProcessor: 'rubberband-processor',
    'master-loudness-processor': 'master-loudness-processor',
    'pcf-processor': 'pcf-processor',
    'openrb-lowpass-processor': 'openrb-lowpass-processor',
};
export const workletChunkName = (processor: string, hash = 'AbCd1234') => `${WORKLET_CHUNK_STEM[processor]}-${hash}.js`;

function uleb(value: number): number[] {
    const out: number[] = [];
    let n = value;
    do {
        let byte = n & 0x7f;
        n >>>= 7;
        if (n !== 0) byte |= 0x80;
        out.push(byte);
    } while (n !== 0);
    return out;
}

function section(id: number, payload: number[]): number[] {
    return [id, ...uleb(payload.length), ...payload];
}

function name(text: string): number[] {
    const bytes = [...Buffer.from(text, 'utf8')];
    return [...uleb(bytes.length), ...bytes];
}

/**
 * A minimal valid module exporting `names` as no-op `() -> ()` functions,
 * optionally importing `env.memory` (plain, or shared like a pthread build).
 */
export function wasmExporting(names: readonly string[], memory: 'none' | 'plain' | 'shared' = 'none'): Buffer {
    const n = names.length;
    const types = section(1, [...uleb(1), 0x60, ...uleb(0), ...uleb(0)]);
    const limits = memory === 'shared' ? [0x03, ...uleb(1), ...uleb(2)] : [0x00, ...uleb(1)];
    const imports = memory === 'none'
        ? []
        : section(2, [...uleb(1), ...name('env'), ...name('memory'), 0x02, ...limits]);
    const funcs = section(3, [...uleb(n), ...names.map(() => 0)]);
    const exports = section(7, [
        ...uleb(n),
        ...names.flatMap((name, i) => {
            const bytes = [...Buffer.from(name, 'utf8')];
            return [...uleb(bytes.length), ...bytes, 0x00, ...uleb(i)];
        }),
    ]);
    const body = [...uleb(0), 0x0b]; // no locals, `end`
    const code = section(10, [...uleb(n), ...names.flatMap(() => [...uleb(body.length), ...body])]);
    return Buffer.from([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        ...types, ...imports, ...funcs, ...exports, ...code,
    ]);
}

const FIXTURES: string[] = [];

interface DistOptions {
    /** Exports the fixture binary actually carries. Defaults to every required one. */
    wasmExports?: readonly string[];
    /** Export map written to the bundle. Defaults to an identity map. */
    exportMap?: Record<string, string>;
    /** Memory import of hyphon_native.st.wasm. A pthread-style shared one must fail. */
    stMemory?: 'plain' | 'shared';
    /** dist/mix_bus.wasm (#1341); `null` leaves it out. */
    mixBus?: MixBusFixtureVariant | null;
    /** dist/rust_osc.wasm (#1664); `null` leaves it out. */
    rustOsc?: RustOscFixtureVariant | null;
    /** dist/cpp_osc.wasm (#1665), the SIMD build; `null` leaves it out. */
    cppOsc?: CppOscFixtureVariant | null;
    /** Which build the dist/cpp_osc.wasm fixture is (default `simd`, as shipped). */
    cppOscBuild?: CppOscFixtureBuild;
    /** dist/cpp_osc_scalar.wasm (#1667), the scalar twin; `null` leaves it out. */
    cppOscScalar?: CppOscFixtureVariant | null;
    /** Which build the dist/cpp_osc_scalar.wasm fixture is (default `scalar`, as shipped). */
    cppOscScalarBuild?: CppOscFixtureBuild;
    /** dist/dwgs_osc.wasm (#1666); `null` leaves it out. */
    dwgsOsc?: DwgsOscFixtureVariant | null;
    /** Bytes appended to hyphon_native.wasm as a custom section (still a valid module). */
    pthreadPadding?: number;
    /** A string the pthread binary must not contain (libomp / embind / run_script). */
    pthreadMarker?: string;
    /** Ship dist/THIRD_PARTY_NOTICES.md (the macro engine's MIT notice). */
    notices?: boolean;
    /** Extra files under dist/assets/, name -> text. */
    extraAssets?: Record<string, string>;
    /** Text appended to a worklet chunk, keyed by processor name. */
    workletSuffix?: Record<string, string>;
    /** Processors whose chunk is left out, as if inlined into a shared chunk. */
    omitWorklets?: readonly string[];
    /** Extra files at the dist/ root (relative path -> bytes), e.g. a stale public/ copy. */
    extraRootFiles?: Record<string, string>;
    /** Ship dist/pyodide/pyodide.js (default true). */
    pyodide?: boolean;
    /**
     * Ship the openrb-338 module, its GPL-3.0 text and its notice section, as
     * the default build does (default true). False is the HYPHON_OPENRB338=0
     * stub dist.
     */
    openrb338?: boolean;
}

/** Custom section (id 0): ignored by engines, so the module stays valid. */
function customSection(sectionName: string, payload: Buffer): Buffer {
    return Buffer.from(section(0, [...name(sectionName), ...payload]));
}

export function makeDist({
    wasmExports,
    exportMap,
    stMemory = 'plain',
    mixBus = 'valid',
    rustOsc = 'valid',
    cppOsc = 'valid',
    cppOscBuild = 'simd',
    cppOscScalar = 'valid',
    cppOscScalarBuild = 'scalar',
    dwgsOsc = 'valid',
    pthreadPadding = 0,
    pthreadMarker,
    notices = true,
    extraAssets = {},
    workletSuffix = {},
    omitWorklets = [],
    extraRootFiles = {},
    pyodide = true,
    openrb338 = true,
}: DistOptions = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'hyphon-dist-'));
    FIXTURES.push(dir);

    const map = exportMap ?? Object.fromEntries(MANIFEST.required.map((n) => [n, n]));
    const binaryExports = wasmExports ?? MANIFEST.required;

    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'native-artifacts.json'), '{}\n');
    // One self-contained chunk per worklet, as `worker: { format: 'es' }` emits
    // in production. check-release-dist.mjs asserts that shape (a worklet scope
    // has no module loader), so the fixture has to have it too.
    for (const worklet of WORKLETS) {
        if (omitWorklets.includes(worklet)) continue;
        writeFileSync(
            join(dir, 'assets', workletChunkName(worklet)),
            `registerProcessor(${JSON.stringify(worklet)}, class {});\n${workletSuffix[worklet] ?? ''}`,
        );
    }
    // A chunk that merely names a processor must still be present for a bundle that omits one.
    for (const worklet of omitWorklets) {
        writeFileSync(join(dir, 'assets', 'shared-ZxCvBnM1.js'), `const n = ${JSON.stringify(worklet)};\n`, { flag: 'a' });
    }
    for (const [file, text] of Object.entries(extraAssets)) writeFileSync(join(dir, 'assets', file), text);
    writeFileSync(join(dir, 'assets', 'index.js'), 'const app = 1;\n');
    // Minimal PWA shell fixture — unrelated to the WASM export gate this file
    // tests, but check-release-dist.mjs now requires it unconditionally.
    writeFileSync(join(dir, 'manifest.webmanifest'), JSON.stringify({ name: 'Hyphon', start_url: './' }));
    writeFileSync(
        join(dir, 'precache-manifest.json'),
        JSON.stringify({ version: 'test', generatedAt: Date.now(), shell: ['./', './manifest.webmanifest', './assets/index.js'] }),
    );
    writeFileSync(join(dir, 'sw.js'), "const BUILD_ID = 'test-build-id';\n");
    // The vendored runtime (pnpm run vendor:pyodide); the gate only needs its entry file.
    if (pyodide) {
        mkdirSync(join(dir, 'pyodide'), { recursive: true });
        writeFileSync(join(dir, 'pyodide', 'pyodide.js'), '// fixture\n');
    }
    if (notices) writeFileSync(join(dir, 'THIRD_PARTY_NOTICES.md'), readFileSync(join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8'));
    if (openrb338) addOpenrb338ToDist(dir, { notice: notices });
    // Glue that declares the same names the map does, so only the binary differs.
    // The single-threaded glue quotes with `'`, as Emscripten emits it.
    const glue = (q: string) =>
        Object.entries(map)
            .map(([bare, minified]) => `Module[${q}_${bare}${q}] = wasmExports[${q}${minified}${q}];`)
            .join('\n');
    writeFileSync(join(dir, 'hyphon_wasm_export_map.json'), JSON.stringify(map, null, 2));
    writeFileSync(join(dir, 'hyphon_native.js'), glue('"'));
    writeFileSync(
        join(dir, 'hyphon_native.wasm'),
        Buffer.concat([
            wasmExporting(binaryExports, 'shared'),
            ...(pthreadPadding ? [customSection('pad', Buffer.alloc(pthreadPadding))] : []),
            ...(pthreadMarker ? [customSection(pthreadMarker, Buffer.alloc(0))] : []),
        ]),
    );
    // The single-threaded profile carries the full contract, the same map, plain memory.
    const required = MANIFEST.required;
    const stMap = Object.fromEntries(required.map((n) => [n, n]));
    writeFileSync(join(dir, 'hyphon_wasm_export_map.st.json'), JSON.stringify(stMap, null, 2));
    writeFileSync(
        join(dir, 'hyphon_native.st.js'),
        required.map((n) => `Module['_${n}'] = wasmExports['${n}'];`).join('\n'),
    );
    writeFileSync(join(dir, 'hyphon_native.st.wasm'), wasmExporting(required, stMemory));
    if (mixBus !== null) writeFileSync(join(dir, 'mix_bus.wasm'), mixBusWasmFixture(mixBus));
    if (rustOsc !== null) writeFileSync(join(dir, 'rust_osc.wasm'), rustOscWasmFixture(rustOsc));
    if (cppOsc !== null) writeFileSync(join(dir, 'cpp_osc.wasm'), cppOscWasmFixture(cppOsc, cppOscBuild));
    if (cppOscScalar !== null) {
        writeFileSync(join(dir, 'cpp_osc_scalar.wasm'), cppOscWasmFixture(cppOscScalar, cppOscScalarBuild));
    }
    if (dwgsOsc !== null) writeFileSync(join(dir, 'dwgs_osc.wasm'), dwgsOscWasmFixture(dwgsOsc));
    for (const [rel, text] of Object.entries(extraRootFiles)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), text);
    }
    return dir;
}

/** The parts of the openrb-338 module a dist carries (scripts/openrb338-flavour.mjs). */
export function addOpenrb338ToDist(
    dir: string,
    { wasm = true, license = true, notice = true }: { wasm?: boolean; license?: boolean; notice?: boolean } = {},
): void {
    if (wasm) writeFileSync(join(dir, 'assets', 'openrb338-Qw3rTy12.wasm'), wasmExporting(['openrb303_abi_version', 'openrb303_create']));
    if (license) {
        mkdirSync(join(dir, 'licenses'), { recursive: true });
        writeFileSync(join(dir, 'licenses', 'openrb338-GPL-3.0.txt'), readFileSync(join(ROOT, 'openrb338', 'LICENSE'), 'utf8'));
    }
    if (notice) {
        const notices = join(dir, 'THIRD_PARTY_NOTICES.md');
        const base = existsSync(notices) ? readFileSync(notices, 'utf8') : '# Third-party notices\n';
        writeFileSync(notices, `${base}\n---\n\n${readFileSync(join(ROOT, 'openrb338', 'THIRD_PARTY_NOTICE.md'), 'utf8')}`);
    }
}

export function runCheck(distDir: string, env: Record<string, string | undefined> = {}): { status: number; output: string } {
    try {
        const output = execFileSync('node', [SCRIPT], {
            cwd: ROOT,
            encoding: 'utf8',
            // The default build (openrb-338 bundled) unless a test opts out.
            env: { ...process.env, HYPHON_OPENRB338: undefined, ...env, HYPHON_DIST_DIR: distDir },
        });
        return { status: 0, output };
    } catch (error) {
        const failure = error as { status?: number; stdout?: string; stderr?: string };
        return {
            status: failure.status ?? 1,
            output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`,
        };
    }
}

/** Remove every fixture made so far (afterEach). */
export function cleanupDistFixtures(): void {
    while (FIXTURES.length) {
        rmSync(FIXTURES.pop()!, { recursive: true, force: true });
    }
}
