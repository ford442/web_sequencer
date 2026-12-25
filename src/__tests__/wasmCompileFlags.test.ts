/**
 * Compile-time contracts that no runtime test can catch, because the artifacts
 * they describe are gitignored and often absent in CI:
 *
 *   1. -ffast-math stays out of the voice module; only the offline mix bus has it.
 *   2. The AssemblyScript modules stay inside the Safari feature intersection.
 *   3. One Emscripten pin, enforced by every em++ script and read by every CI job;
 *      the voice module links at -O3 + LTO with no embind / main() / OpenMP.
 *   4. index.html boots with no remote script and no `unsafe-eval`.
 *   5. No module an AudioWorklet loads may grow its memory or throw.
 *
 * See docs/wasm/BUILD_NOTES.md.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { releaseSteps } from '../../scripts/release.mjs';
// @ts-expect-error -- scripts/*.mjs has no project-referenced types
import * as worldsScript from '../../scripts/native-worlds.mjs';

const REPO_ROOT = join(__dirname, '../..');
// Audited boundary: scripts/native-worlds.mjs is untyped JS.
const { defineWorlds } = worldsScript as unknown as {
    defineWorlds: (repoRoot: string) => { id: string; inputs: { name: string }[] }[];
};
const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8');
// Source with line and block comments removed: the kernels' comments name the instructions they avoid.
const withoutComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

/**
 * Strip full-line `#` comments. These files document the very flags they must not
 * pass, so a naive substring assertion would fire on the explanation rather than
 * on a real regression.
 */
const withoutShellComments = (src: string) =>
    src.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');

/** Same idea for the inline module scripts in index.html. */
const withoutJsLineComments = (src: string) =>
    src.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');

const buildSh = read('emscripten/build.sh');
const rubberbandSh = read('emscripten/build_rubberband.sh');
const mixBusSh = read('emscripten/build_mix_bus.sh');
const toolchainEnvSh = read('emscripten/toolchain_env.sh');
const indexHtml = read('index.html');
const bootstrapTs = read('src/pyodide/bootstrap.ts');
const toolchain = JSON.parse(read('emscripten/toolchain.json')) as {
    emscripten: { version: string };
    pyodide: { version: string; publicPath: string; files: string[]; packages: string[] };
};
const packageJson = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
const asconfig = JSON.parse(read('asconfig.json')) as {
    options: Record<string, unknown>;
    targets: Record<string, Record<string, unknown>>;
};
/** Effective asc options for a `build:wasm:*` script: asconfig.json `options` + its `--target`. */
function ascOptions(script: string): Record<string, unknown> {
    const cmd = packageJson.scripts[script];
    expect(cmd, `${script} missing`).toBeTruthy();
    const target = /--config asconfig\.json --target (\w+)/.exec(cmd)?.[1];
    expect(target, `${script} must use asconfig.json`).toBeTruthy();
    expect(asconfig.targets[target!], `asconfig.json has no target ${target}`).toBeTruthy();
    return { ...asconfig.options, ...asconfig.targets[target!] };
}

describe('-ffast-math audit', () => {
    // -ffast-math implies -ffinite-math-only / -fno-signed-zeros. Applied to the
    // recursive TB-303 and diode-ladder filter sections it lets a NaN latch instead
    // of settling, and reassociated accumulation drifts the committed 303
    // spectrogram baselines.
    const voiceSources = [
        'open303_wrapper.cpp',
        'jc303_wrapper.cpp',
        'highfid303_wrapper.cpp',
        'prophecy_wrapper.cpp',
        'drumkit_wrapper.cpp',
    ];

    it('is not a global compile flag', () => {
        expect(buildSh).not.toMatch(/OPT_FLAGS="[^"]*-ffast-math/);
        expect(buildSh).not.toMatch(/CXXFLAGS="[^"]*-ffast-math/);
    });

    it('is not passed anywhere in the voice module (#1341)', () => {
        // audio_dsp.cpp was its only fast-math TU; it left for build_mix_bus.sh.
        expect(withoutShellComments(buildSh)).not.toContain('-ffast-math');
        expect(buildSh).not.toContain('compile_cpp_fast');
    });

    it('compiles every voice wrapper IEEE-safe', () => {
        for (const src of voiceSources) {
            expect(buildSh, `${src} must use compile_cpp`).toContain(`compile_cpp "$SCRIPT_DIR/${src}"`);
            expect(buildSh, `${src} must not use compile_cpp_fast`)
                .not.toContain(`compile_cpp_fast "$SCRIPT_DIR/${src}"`);
        }
        // The rosic Open303 DSP is compiled by loop, also via compile_cpp.
        expect(buildSh).toMatch(/for f in \$REPO_ROOT\/third_party\/open303\/\*\.cpp; do\s*\n\s*compile_cpp "\$f"/);
    });

    it('is scoped to the release mix bus — one TU, no recursive state (#1341)', () => {
        const fastLines = withoutShellComments(mixBusSh)
            .split('\n')
            .filter((line) => line.includes('-ffast-math'));
        expect(fastLines).toHaveLength(1);
        expect(fastLines[0]).toMatch(/^\s*OPT_FLAGS="-O3 -ffast-math -flto"$/);
        // One source file, and the debug profile stays IEEE.
        expect(mixBusSh.match(/em\+\+ "\$SCRIPT_DIR\/[^"]+"/g)).toEqual(['em++ "$SCRIPT_DIR/mix_bus.cpp"']);
        expect(mixBusSh).toMatch(/OPT_FLAGS="-O1 -g3"/);
    });

    it('does not reintroduce fast-math in the Rubber Band module', () => {
        // Phase-vocoder accumulators and the resampler are the same class of code.
        expect(withoutShellComments(rubberbandSh)).not.toContain('-ffast-math');
    });
});

describe('standalone em++ modules link like the voice module (rubberband, mix bus)', () => {
    // The -O1 link was the emsdk 3.1.51 wasm-opt workaround (BUILD_NOTES#wasm-opt);
    // on the 6.0.9 pin every em++ module links release at -O3 with LTO.
    it('links rubberband.wasm at -O3 -flto, compiled with LTO and without fast-math', () => {
        expect(rubberbandSh).toContain('OPT_FLAGS="-O3 -funroll-loops -flto"');
        expect(rubberbandSh).toContain('LINK_PROFILE_FLAGS="-O3 -flto -s ASSERTIONS=0"');
    });

    it('links mix_bus.wasm at -O3 -flto; fast-math stays on its compile only', () => {
        expect(mixBusSh).toContain('OPT_FLAGS="-O3 -ffast-math -flto"');
        expect(mixBusSh).toContain('LINK_PROFILE_FLAGS="-O3 -flto -s ASSERTIONS=0"');
    });

    it('no em++ release link is held at -O1 any more', () => {
        for (const [name, src] of [['build_rubberband.sh', rubberbandSh], ['build_mix_bus.sh', mixBusSh], ['build.sh', buildSh]]) {
            const release = withoutShellComments(src).split(/\nelse\n/)[1] ?? '';
            expect(release, name).not.toMatch(/LINK_PROFILE_FLAGS="-O1\b/);
        }
    });
});

describe('AssemblyScript browser matrix', () => {
    const asScripts = [
        'build:wasm:oscillators',
        'build:wasm:wamfilter',
        'build:wasm:freezer',
        'build:wasm:fft',
        'build:wasm:audioexport',
        'build:wasm:xmexport',
    ];

    it('ships no WasmGC module', () => {
        // WasmGC trails every other feature in Safari, and nothing in assembly/ needs
        // GC semantics — these are numeric kernels over linear memory. An unsupported
        // target is a CompileError for the whole module, not a degraded feature.
        for (const name of asScripts) {
            const opts = ascOptions(name);
            expect(opts.target, `${name} must not target wasm-gc`).not.toBe('wasm-gc');
            expect(opts.enable, `${name} must not enable gc`).not.toContain('gc');
        }
    });

    it('keeps every module inside the Safari intersection', () => {
        for (const name of asScripts) {
            const opts = ascOptions(name);
            expect(opts.enable).toContain('simd');
            expect(opts.enable).toContain('bulk-memory');
            // Relaxed SIMD is the second-narrowest feature after WasmGC, and nothing in
            // assembly/ writes a relaxed instruction for it to apply to — enabling it
            // still produces a byte-identical module. See BUILD_NOTES#assemblyscript-browser-matrix.
            expect(opts.enable, `${name} must not enable relaxed-simd`).not.toContain('relaxed-simd');
        }
    });

    it('enables threads on no module: none uses atomics or shared memory', () => {
        // The oscillators' --enable threads was dead: assembly/oscillators.ts has
        // no atomics and WasmOscillator.ts uses the module's own non-shared memory
        // (the module built without it is byte-identical).
        for (const name of asScripts) {
            expect(ascOptions(name).enable, name).not.toContain('threads');
        }
        expect(read('assembly/oscillators.ts')).not.toMatch(/\batomic\.|Atomics/);
    });

    it('writes no relaxed-SIMD instruction anywhere in assembly/ (the flag is off, so it would not compile in)', () => {
        for (const file of readdirSync(join(REPO_ROOT, 'assembly')).filter((f) => f.endsWith('.ts'))) {
            const code = withoutComments(read(`assembly/${file}`));
            expect(code, file).not.toMatch(/\brelaxed_\w+|\.relaxed\b/);
        }
    });

    it('the oscillator kernel is vectorized by hand: the render loop is f32x4 / f64x2, not scalar code a flag cannot speed up (#1663)', () => {
        // `--enable simd` on scalar source emits no vector instruction at all (the module
        // is byte-identical with and without it), so the intrinsics have to be in the source.
        // WasmOscillator.simd.realWasm.test.ts checks the same thing on the built bytes.
        const osc = withoutComments(read('assembly/oscillators.ts'));
        const biquad = withoutComments(read('assembly/biquad.ts'));
        expect(osc).toMatch(/\bf32x4\.mul\(/);
        expect(osc).toMatch(/\bf64x2\.floor\(/);
        expect(osc).toMatch(/\bblock4\(/);
        expect(biquad).toMatch(/export function prepareBlock4\b/);
        expect(biquad).toMatch(/\bf64x2\.mul\(/);
        // The filter state stays f64: f32 cannot represent a 20 Hz lowpass at 48 kHz.
        expect(biquad).not.toMatch(/\bf32x4\.(mul|add)\(/);
    });

    it('keeps the capability probe available for a future relaxed kernel', () => {
        // The probe is what makes adding a relaxed sibling a load-time decision
        // instead of a hard CompileError; it must not be deleted as "unused".
        const loader = read('src/engines/WasmOscillator.ts');
        expect(loader).toContain('supportsRelaxedSimd');
        expect(loader).toContain('relaxed_swizzle');
    });
});

describe('Emscripten pin (#toolchain-pin)', () => {
    const emccScripts = {
        'emscripten/build.sh': buildSh,
        'emscripten/build_rubberband.sh': rubberbandSh,
        'emscripten/build_mix_bus.sh': mixBusSh,
    };
    const workflowsWithEmsdk = readdirSync(join(REPO_ROOT, '.github/workflows'))
        .filter((f) => f.endsWith('.yml'))
        .map((f) => [f, read(`.github/workflows/${f}`)] as const)
        .filter(([, yml]) => yml.includes('setup-emsdk'));

    it('is a 6.x release, recorded once', () => {
        expect(toolchain.emscripten.version).toMatch(/^6\.\d+\.\d+$/);
    });

    it('every em++ build script sources the version check instead of a bare emsdk_env.sh', () => {
        for (const [name, src] of Object.entries(emccScripts)) {
            expect(src, name).toMatch(/source "\$(?:SCRIPT_DIR|REPO_ROOT\/emscripten)\/toolchain_env\.sh"/);
            expect(withoutShellComments(src), name).not.toContain('emsdk_env.sh');
        }
    });

    it('toolchain_env.sh fails on any emcc other than the pin', () => {
        expect(toolchainEnvSh).toContain("require('$_HYPHON_TOOLCHAIN_DIR/toolchain.json').emscripten.version");
        expect(toolchainEnvSh).toContain('emcc -dumpversion');
        expect(toolchainEnvSh).toMatch(/exit 1/);
    });

    it('every CI job that installs emsdk reads the pin from toolchain.json', () => {
        expect(workflowsWithEmsdk.length).toBeGreaterThan(0);
        for (const [file, yml] of workflowsWithEmsdk) {
            expect(yml, file).toContain('emscripten/toolchain.json');
            expect(yml, file).not.toMatch(/version:\s*['"]?\d+\.\d+\.\d+/);
            expect(yml, file).not.toMatch(/emcc\d+\.\d+\.\d+/);
        }
    });
});

describe('voice module link (hyphon_native)', () => {
    const code = withoutShellComments(buildSh);

    it('links release at -O3 with LTO, in-band (no out-of-band optimizer)', () => {
        expect(buildSh).toContain('OPT_FLAGS="-O3 -funroll-loops -flto"');
        expect(buildSh).toContain('LINK_PROFILE_FLAGS="-O3 -flto -s ASSERTIONS=0"');
        expect(existsSync(join(REPO_ROOT, 'tools/optimize.sh'))).toBe(false);
        expect(packageJson.scripts.optimize).toBeUndefined();
    });

    it('keeps wasm import/export names unminified for the hand-instantiating worklets', () => {
        expect(code).toMatch(/BASE_LINK_FLAGS="[^"]*-lexports\.js/);
    });

    it('uses the -pthread spelling, no legacy USE_PTHREADS / WASM_BIGINT settings', () => {
        expect(code).not.toContain('USE_PTHREADS');
        expect(code).not.toContain('WASM_BIGINT');
        expect(code).toMatch(/PTHREAD_LINK_FLAGS="[^"]*-pthread/);
    });

    it('has no embind, RTTI, exceptions, main() or OpenMP', () => {
        expect(code).not.toContain('--bind');
        expect(code).not.toContain('-frtti');
        expect(code).toContain('-fno-exceptions');
        expect(code).not.toMatch(/main\.cpp|pyodide_bootstrap|--post-js|libomp|-fopenmp/);
        for (const f of ['main.cpp', 'pyodide_bootstrap.js', 'libomp.a', 'omp.h', 'openmp_patches.sh']) {
            expect(existsSync(join(REPO_ROOT, 'emscripten', f)), f).toBe(false);
        }
        for (const w of ['open303', 'jc303', 'highfid303', 'prophecy', 'drumkit']) {
            const src = read(`emscripten/${w}_wrapper.cpp`);
            expect(src, w).not.toContain('EMSCRIPTEN_BINDINGS');
            expect(src, w).not.toContain('emscripten/bind.h');
        }
    });

    it('builds both threading profiles --no-entry, differing only in threads and memory', () => {
        const link = /BASE_LINK_FLAGS="([^"]*)"/.exec(buildSh)?.[1] ?? '';
        expect(link).toContain('--no-entry');
        expect(buildSh).toContain('PTHREAD_EXPORTS="$VOICE_EXPORTS"');
        expect(buildSh).toContain('ST_EXPORTS="$VOICE_EXPORTS"');
    });

    it('fails the build if libomp / embind / emscripten_run_script reach either wasm', () => {
        expect(code).toContain('check_hyphon_st_module.mjs" --fixed-memory-mb "$ST_INITIAL_MEMORY_MB" "${OUTPUT_ST_JS%.js}.wasm"');
        expect(code).toContain('check_hyphon_st_module.mjs" --symbols-only --fixed-memory-mb "$INITIAL_MEMORY_MB" "${OUTPUT_JS%.js}.wasm"');
    });

    it('emits no pthread *.worker.js shim (the pinned emcc inlines workers)', () => {
        expect(existsSync(join(REPO_ROOT, 'scripts/ensure-pthread-worker-stamp.mjs'))).toBe(false);
        expect(code).not.toContain('worker.js');
    });

    it('release and emcc builds re-check the linked wasm, not only glue — both profiles', () => {
        for (const changed of [false, true]) {
            const cmd = releaseSteps({ changed }).map((step) => step.join(' ')).join(' && ');
            expect(cmd, String(changed)).toContain('--glue public/hyphon_native.js --wasm public/hyphon_native.wasm');
            expect(cmd, String(changed)).toContain(
                '--map public/hyphon_wasm_export_map.st.json --glue public/hyphon_native.st.js --wasm public/hyphon_native.st.wasm',
            );
            // A just-built artifact that is missing fails; it does not warn and exit 0.
            expect(cmd.match(/check_wasm_export_map\.mjs --require-artifacts/g), String(changed)).toHaveLength(2);
        }
        // One chain, two package.json aliases: --changed is the only difference.
        expect(packageJson.scripts['build:release']).toBe('node scripts/release.mjs');
        expect(packageJson.scripts['build:release:changed']).toBe('node scripts/release.mjs --changed');
        expect(code).toContain('--wasm');
        const ci = read('.github/workflows/ci.yml');
        expect(ci).toContain('check:exports --require-artifacts --glue public/hyphon_native.js --wasm public/hyphon_native.wasm');
        expect(ci).toContain('check:exports --require-artifacts --skip-modules --map public/hyphon_wasm_export_map.st.json');
    });
});

describe('worklet-loaded wasm is real-time safe: fixed memory, no throw', () => {
    // Every em++ module an AudioWorklet instantiates. Growing memory there replaces
    // the buffer under every heap view (for a SAB, mid-quantum); an exception in
    // JS-trampoline mode crosses into JS on every invoke_*. AGENTS.md: "no
    // worklet-loaded wasm may grow memory or throw". (mix_bus runs in a Worker.)
    const workletModules = {
        'emscripten/build.sh': buildSh,
        'emscripten/build_rubberband.sh': rubberbandSh,
    };

    it('passes ALLOW_MEMORY_GROWTH=0 (and ABORTING_MALLOC=0, so malloc fails soft) and never =1', () => {
        for (const [name, src] of Object.entries(workletModules)) {
            const code = withoutShellComments(src);
            expect(code, name).toContain('-s ALLOW_MEMORY_GROWTH=0');
            expect(code, name).toContain('-s ABORTING_MALLOC=0');
            expect(code, name).not.toMatch(/ALLOW_MEMORY_GROWTH=1/);
            expect(code, name).not.toContain('MAXIMUM_MEMORY');
        }
    });

    it('builds without embind, exceptions or RTTI', () => {
        for (const [name, src] of Object.entries(workletModules)) {
            const code = withoutShellComments(src);
            expect(code, name).not.toContain('--bind');
            expect(code, name).not.toMatch(/-fexceptions|-fwasm-exceptions|-frtti/);
            expect(code, name).toContain('-fno-exceptions');
            // Redundant on the 6.x pin (the default), and noise in a flags audit.
            expect(code, name).not.toMatch(/-s WASM=1\b/);
        }
    });

    it('Rubber Band is a plain C ABI: no EMSCRIPTEN_BINDINGS, and its throw sites compiled out', () => {
        const wrapper = withoutJsLineComments(read('emscripten/rubberband_wrapper.cpp'));
        expect(wrapper).not.toContain('EMSCRIPTEN_BINDINGS');
        expect(wrapper).not.toContain('emscripten/bind.h');
        expect(wrapper).toContain('extern "C"');
        expect(wrapper).not.toMatch(/std::vector/);
        const code = withoutShellComments(rubberbandSh);
        expect(code).toContain('-DNO_EXCEPTIONS');
        expect(code).toContain('-fno-rtti');
        expect(code).not.toContain('EMSCRIPTEN_HAS_UNBOUND_TYPE_NAMES');
        // Each worklet loader goes through the typed rb_* wrapper, never an embind class.
        for (const f of ['src/audio-worklets/rubberband-processor.ts', 'src/audio-worklets/sustain-processor.ts']) {
            const src = read(f);
            expect(src, f).toContain("from \"./rubberband/stretcher\"");
            expect(src, f).not.toContain('module.RubberBandStretcher');
        }
    });

    it('Rubber Band has no Emscripten glue: the worklets instantiate the wasm by hand (#1596 follow-up P3)', () => {
        const code = withoutShellComments(rubberbandSh);
        expect(code).not.toMatch(/MODULARIZE|EXPORT_ES6|EXPORT_NAME|EXPORTED_RUNTIME_METHODS|--pre-js|--bind/);
        // Readable import/export names: instantiate.ts binds them by name.
        expect(code).toContain('-lexports.js');
        expect(code).toContain('--no-entry');
        // The JS emcc writes goes to the temp dir, never into src/.
        expect(code).not.toContain('src/audio-worklets/rubberband-lib');
        expect(existsSync(join(REPO_ROOT, 'src/audio-worklets/rubberband-lib.js'))).toBe(false);
        expect(existsSync(join(REPO_ROOT, 'src/audio-worklets/rubberband-lib.d.ts'))).toBe(false);
        expect(existsSync(join(REPO_ROOT, 'emscripten/rubberband-pre.js'))).toBe(false);
        for (const f of ['src/audio-worklets/rubberband-processor.ts', 'src/audio-worklets/sustain-processor.ts']) {
            const src = read(f);
            expect(src, f).toContain('from "./rubberband/instantiate"');
            expect(src, f).not.toContain('rubberband-lib');
        }
    });

    it('takes every memory size from wasm_memory_budget.json and checks the linked wasm against it', () => {
        expect(withoutShellComments(rubberbandSh)).toContain('check_rubberband_module.mjs');
        expect(buildSh).toContain('hyphonNative.initialMemoryMb');
        expect(buildSh).toContain('hyphonNativeSt.initialMemoryMb');
        expect(withoutShellComments(buildSh)).toContain('--fixed-memory-mb "$ST_INITIAL_MEMORY_MB"');
        expect(withoutShellComments(buildSh)).toContain('--fixed-memory-mb "$INITIAL_MEMORY_MB"');
    });

    it('links the stack probe into the debug profile only', () => {
        const code = withoutShellComments(buildSh);
        expect(code).toMatch(/if \[ "\$BUILD_PROFILE" = "debug" \]; then\s*\n\s*compile_cpp "\$SCRIPT_DIR\/core\/stack_probe\.cpp"/);
        expect(code).toContain('hyphon_native_exports.mjs" --profile "$BUILD_PROFILE"');
    });
});

describe('repo hygiene (#1596 follow-up P5)', () => {
    it('rubberband/ is vendored, not a submodule', () => {
        expect(read('.gitmodules')).not.toMatch(/submodule "rubberband"/);
        expect(withoutShellComments(rubberbandSh)).not.toContain('submodule update');
    });

    it('no CI workflow installs or caches Rust (rust-audio is bench-only, openrb338 opt-in)', () => {
        for (const f of readdirSync(join(REPO_ROOT, '.github/workflows')).filter((n) => n.endsWith('.yml'))) {
            const yml = read(`.github/workflows/${f}`);
            expect(yml, f).not.toContain('dtolnay/rust-toolchain');
            expect(yml, f).not.toMatch(/rust-audio\/(target|src|Cargo)/);
            expect(yml, f).not.toContain('public/rust-wasm/');
        }
    });

    it('pins one Rust release for every crate, and hashes the pin into its native world', () => {
        const crates = ['rust-audio', 'dwgs-audio', 'openrb338'];
        const pins = crates.map((crate) => {
            const file = read(`${crate}/rust-toolchain.toml`);
            expect(file, crate).toMatch(/^targets = \["wasm32-unknown-unknown"\]$/m);
            return /^channel = "(\d+\.\d+\.\d+)"$/m.exec(file)?.[1];
        });
        expect(pins[0]).toBeTruthy();
        expect(new Set(pins).size, pins.join(' / ')).toBe(1);
        for (const [id, crate] of [['rust-osc', 'rust-audio'], ['dwgs-osc', 'dwgs-audio']]) {
            const world = defineWorlds(REPO_ROOT).find((w) => w.id === id);
            expect(world?.inputs.map((input) => input.name)).toContain(`${crate}/rust-toolchain.toml`);
        }
    });

    it('openrb338 is built with SIMD like every other shipped-capable module', () => {
        expect(read('openrb338/build.sh')).toMatch(/RUSTFLAGS="\$\{RUSTFLAGS:-\} -C target-feature=\+simd128" \\\n\s*cargo build --release --target wasm32-unknown-unknown/);
    });

    it('the docs name the real toolchain pin', () => {
        const pin = toolchain.emscripten.version;
        // CLAUDE.md points at the pin file instead of repeating a number that can go stale.
        const claude = read('CLAUDE.md');
        expect(claude).toContain('emscripten/toolchain.json');
        expect(claude).not.toMatch(/Emscripten \*{0,2}\d+\.\d+\.\d+/);
        const agents = read('AGENTS.md');
        expect(agents).toContain(`Emscripten ${pin}`);
        expect(agents).not.toMatch(/Emscripten \*{0,2}6\.0\.(?!13\b)\d+/);
        expect(read('AGENTS.md')).toContain('No worklet-loaded wasm may grow memory or throw');
        // BUILD_NOTES' pin section points at the file too; its number had gone stale.
        const pinSection = /### Toolchain pin\n([\s\S]*?)\n#{2,3} /.exec(read('docs/wasm/BUILD_NOTES.md'))?.[1];
        expect(pinSection).toContain('emscripten/toolchain.json');
        expect(pinSection).not.toMatch(/\b\d+\.\d+\.\d+\b/);
    });
});

describe('CSP-legal boot path', () => {
    it('loads no script from a remote origin', () => {
        const scriptSrcs = [...indexHtml.matchAll(/<script[^>]*\ssrc=["']([^"']+)["']/gi)]
            .map((m) => m[1]);
        expect(scriptSrcs.filter((src) => /^(https?:)?\/\//i.test(src))).toEqual([]);
        expect(indexHtml).not.toContain('cdn.jsdelivr.net');
    });

    it('has no eval-family importer', () => {
        // ADR 0001: no `unsafe-eval`. `new Function` is eval for CSP purposes.
        const mainTsx = read('src/main.tsx');
        expect(withoutJsLineComments(indexHtml)).not.toMatch(/new\s+Function\s*\(/);
        expect(withoutJsLineComments(mainTsx)).not.toMatch(/new\s+Function\s*\(/);
        expect(withoutJsLineComments(bootstrapTs)).not.toMatch(/new\s+Function\s*\(|\beval\s*\(/);
    });

    it('points Pyodide at the vendored same-origin copy', () => {
        expect(bootstrapTs).not.toContain('cdn.jsdelivr.net');
        // Base-path aware: the deploy base, not a hard-coded '/pyodide/'.
        expect(bootstrapTs).toContain('`${import.meta.env.BASE_URL}pyodide/`');
        // indexURL matters as much as the script tag: without it Pyodide derives its
        // own asset base and can still leave the origin.
        expect(bootstrapTs).toContain('indexURL: base');
    });

    it('never instantiates the voice glue on the main thread', () => {
        // main.tsx used to import() hyphon_native.js only to run main() → Pyodide.
        // An index.html top-level-await of it also blocked first paint (#1229 era).
        const mainTsx = read('src/main.tsx');
        expect(withoutJsLineComments(mainTsx)).not.toMatch(/import\([^)]*hyphon_native/);
        expect(withoutJsLineComments(mainTsx)).not.toContain("'hyphon_native.js'");
        expect(indexHtml).not.toMatch(/await import\(/);
    });

    it('can vendor Pyodide reproducibly from the pin', () => {
        expect(packageJson.scripts['vendor:pyodide']).toContain('fetch-pyodide.mjs');
        expect(toolchain.pyodide.version).toMatch(/^\d+\.\d+\.\d+$/);
        expect(toolchain.pyodide.files).toContain('pyodide.js');
        expect(toolchain.pyodide.files).toContain('pyodide-lock.json');
        // The bootstrap loads these; without the wheels, same-origin resolution 404s.
        expect(toolchain.pyodide.packages).toEqual(['numpy', 'scipy']);
        expect(bootstrapTs).toContain("loadPackage(['numpy', 'scipy'])");
    });

    it('keeps the vendored runtime out of git', () => {
        expect(read('.gitignore')).toContain('public/pyodide/');
    });
});
