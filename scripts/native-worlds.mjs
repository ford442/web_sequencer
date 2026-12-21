/**
 * Four Worlds registry for incremental native builds and preflight.
 *
 * Each world lists content-hashed inputs, expected outputs, and the exact
 * `pnpm run …` command that rebuilds it. Keep this file the single place that
 * names worlds so `check:native` and `build:native:changed` cannot drift.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { plaitsHashInputs } from '../tools/plaits_sources.mjs';

export const STAMP_REL = path.join('.cache', 'native', 'stamps.json');
export const CACHE_MANIFEST_REL = path.join('.cache', 'native', 'native-artifacts.json');

const AS_MODULES = [
  { id: 'as-oscillators', source: 'assembly/oscillators.ts', script: 'build:wasm:oscillators', stem: 'oscillators', shared: ['assembly/biquad.ts'] },
  // The "WASM OSC filter" (#1663): assembly/biquad.ts as a streaming worklet filter.
  { id: 'as-wamfilter', source: 'assembly/wamFilter.ts', script: 'build:wasm:wamfilter', stem: 'wamFilter', shared: ['assembly/biquad.ts', 'assembly/distortion.ts'] },
  { id: 'as-freezer', source: 'assembly/trackFreezer.ts', script: 'build:wasm:freezer', stem: 'trackFreezer' },
  { id: 'as-fft', source: 'assembly/fft.ts', script: 'build:wasm:fft', stem: 'fft' },
  { id: 'as-audioexport', source: 'assembly/audioExport.ts', script: 'build:wasm:audioexport', stem: 'audioExport' },
  { id: 'as-xmexport', source: 'assembly/xmExport.ts', script: 'build:wasm:xmexport', stem: 'xmExport' },
];

export function defaultRepoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

export function loadPackageScripts(repoRoot) {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  return pkg.scripts ?? {};
}

export function loadMemoryBudget(repoRoot) {
  return JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'emscripten', 'wasm_memory_budget.json'), 'utf8'),
  );
}

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/**
 * Recursively list files under `dir`, skipping named directories.
 * Returns paths relative to `repoRoot`, POSIX-separated.
 */
export function walkFiles(repoRoot, relDir, { excludeDirNames = new Set() } = {}) {
  const abs = path.join(repoRoot, relDir);
  if (!exists(abs)) return [];
  const out = [];
  const stack = [abs];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.' || entry.name === '..') continue;
      if (entry.isDirectory()) {
        if (excludeDirNames.has(entry.name)) continue;
        stack.push(path.join(current, entry.name));
        continue;
      }
      if (entry.isFile()) {
        const full = path.join(current, entry.name);
        out.push(path.relative(repoRoot, full).split(path.sep).join('/'));
      }
    }
  }
  return out.sort();
}

function textInput(name, text) {
  return { kind: 'text', name, text: String(text ?? '') };
}

function fileInput(relPath) {
  return { kind: 'file', name: relPath };
}

/**
 * @param {string} repoRoot
 * @param {Record<string, string>} [scripts]
 */
export function defineWorlds(repoRoot, scripts = loadPackageScripts(repoRoot)) {
  const budgetRel = 'emscripten/wasm_memory_budget.json';
  const asWorlds = AS_MODULES.map((mod) => ({
    id: mod.id,
    world: 'assemblyscript',
    rebuildCommand: `pnpm run ${mod.script}`,
    inputs: [
      fileInput(mod.source),
      ...(mod.shared ?? []).map(fileInput),
      fileInput(budgetRel),
      fileInput('package.json'),
      fileInput('asconfig.json'),
      textInput(`script:${mod.script}`, scripts[mod.script] ?? ''),
    ],
    outputs: [
      `src/wasm/${mod.stem}.wasm`,
      `src/wasm/${mod.stem}.js`,
      `src/wasm/${mod.stem}.d.ts`,
    ],
    toolchain: 'asc',
  }));

  // Rubber Band lives in its own world now (see BUILD_NOTES#module-split), so its
  // sources must not re-stale the voice module on every stretcher change.
  const RUBBERBAND_OWNED = new Set([
    'emscripten/build_rubberband.sh',
    'emscripten/rubberband_wrapper.cpp',
    'emscripten/rubberband_fx.cpp',
    'emscripten/rubberband_fx.h',
    'emscripten/rubberband-pre.js',
  ]);
  // The offline mix bus (#1341) is its own module too: a mix-kernel edit must
  // not rebuild the voices, and vice versa.
  const MIX_BUS_OWNED = new Set([
    'emscripten/build_mix_bus.sh',
    'emscripten/mix_bus.cpp',
  ]);
  // The cpp-* oscillator (#1665) is its own standalone module as well: a kernel
  // edit rebuilds only public/cpp_osc.wasm and its scalar twin, never the voice module.
  const CPP_OSC_OWNED = new Set([
    'emscripten/build_cpp_osc.sh',
    'emscripten/cpp_osc.cpp',
  ]);
  // The Emscripten pin and the script that enforces it: moving the pin must
  // rebuild every em++ world, not only the voice module (whose emscripten/**
  // walk below picks both up anyway).
  const EMCC_PIN_INPUTS = ['emscripten/toolchain.json', 'emscripten/toolchain_env.sh'];
  // One export manifest for all three em++ modules (#1596 follow-up P3): editing
  // the rubberband or mixBus section must rebuild that module, not just the voices.
  const EXPORT_SURFACE_INPUTS = ['emscripten/wasm_export_manifest.json', 'tools/hyphon_native_exports.mjs'];
  const emccFiles = walkFiles(repoRoot, 'emscripten', {
    excludeDirNames: new Set(['temp_build', 'temp_build_rubberband', 'tests']),
  }).filter((rel) => !RUBBERBAND_OWNED.has(rel) && !MIX_BUS_OWNED.has(rel) && !CPP_OSC_OWNED.has(rel));
  const rubberbandSrc = walkFiles(repoRoot, 'rubberband/src', {
    excludeDirNames: new Set(['.git']),
  });
  // Vendored rosic Open303 DSP (third_party/open303): build.sh compiles it into
  // hyphon_native (the standalone public/jc303* build is gone).
  const open303Dsp = walkFiles(repoRoot, 'third_party/open303', {
    excludeDirNames: new Set(['.git']),
  });
  // macro-* voices: the vendored Plaits/stmlib sources (third_party submodules)
  // and the staging + denormal-guard step that turns them into what em++ sees.
  const plaitsInputs = [
    ...plaitsHashInputs(repoRoot),
    'tools/plaits_sources.mjs',
    'tools/plaits_wasm_patches.mjs',
  ];

  // rust-* oscillator family (#1664): its own world, so a kernel edit rebuilds
  // only public/rust_osc.wasm. The crate's target/ is cargo's cache, not input.
  const rustOscSrc = walkFiles(repoRoot, 'rust-audio', {
    excludeDirNames: new Set(['target', 'pkg']),
  });
  // dwgs-* oscillator family (#1666): same shape, its own crate and world.
  const dwgsOscSrc = walkFiles(repoRoot, 'dwgs-audio', {
    excludeDirNames: new Set(['target']),
  });

  return [
    ...asWorlds,
    {
      id: 'emcc',
      world: 'emcc',
      rebuildCommand: 'pnpm run build:emcc',
      inputs: [
        ...emccFiles.map(fileInput),
        ...open303Dsp.map(fileInput),
        ...plaitsInputs.map(fileInput),
        fileInput('emscripten/wasm_export_manifest.json'),
        fileInput('tools/hyphon_native_exports.mjs'),
        fileInput('tools/extract_wasm_export_map.mjs'),
        fileInput('tools/check_hyphon_st_module.mjs'),
        fileInput(budgetRel),
      ],
      // Two link profiles from one build (BUILD_NOTES#threading-profiles):
      // pthread (shared memory) and single-threaded (.st, plain memory).
      outputs: [
        'public/hyphon_native.js',
        'public/hyphon_native.wasm',
        'public/hyphon_wasm_export_map.json',
        'public/hyphon_native.st.js',
        'public/hyphon_native.st.wasm',
        'public/hyphon_wasm_export_map.st.json',
      ],
      toolchain: 'emcc',
    },
    {
      id: 'rubberband',
      world: 'rubberband',
      rebuildCommand: 'pnpm run build:wasm:rubberband',
      inputs: [
        ...rubberbandSrc.map(fileInput),
        ...[...RUBBERBAND_OWNED].sort().map(fileInput),
        ...EXPORT_SURFACE_INPUTS.map(fileInput),
        fileInput('tools/check_rubberband_module.mjs'),
        ...EMCC_PIN_INPUTS.map(fileInput),
        fileInput(budgetRel),
      ],
      outputs: [
        'public/rubberband.wasm',
      ],
      toolchain: 'emcc',
    },
    {
      id: 'mixbus',
      world: 'mixbus',
      rebuildCommand: 'pnpm run build:wasm:mixbus',
      inputs: [
        ...[...MIX_BUS_OWNED].sort().map(fileInput),
        ...EXPORT_SURFACE_INPUTS.map(fileInput),
        fileInput('tools/check_mix_bus_module.mjs'),
        ...EMCC_PIN_INPUTS.map(fileInput),
        fileInput(budgetRel),
      ],
      outputs: ['public/mix_bus.wasm'],
      toolchain: 'emcc',
    },
    {
      id: 'cpp-osc',
      world: 'cpposc',
      rebuildCommand: 'pnpm run build:wasm:cpp',
      inputs: [
        ...[...CPP_OSC_OWNED].sort().map(fileInput),
        ...EXPORT_SURFACE_INPUTS.map(fileInput),
        fileInput('tools/check_cpp_osc_module.mjs'),
        ...EMCC_PIN_INPUTS.map(fileInput),
        fileInput(budgetRel),
      ],
      outputs: ['public/cpp_osc.wasm', 'public/cpp_osc_scalar.wasm'],
      toolchain: 'emcc',
    },
    {
      id: 'rust-osc',
      world: 'rust',
      rebuildCommand: 'pnpm run build:wasm:rust',
      inputs: [
        ...rustOscSrc.map(fileInput),
        fileInput('scripts/build-rust-osc.mjs'),
        fileInput('tools/check_rust_osc_module.mjs'),
        fileInput('emscripten/wasm_export_manifest.json'),
        fileInput(budgetRel),
      ],
      outputs: ['public/rust_osc.wasm'],
      toolchain: 'cargo',
    },
    {
      id: 'dwgs-osc',
      world: 'dwgs',
      rebuildCommand: 'pnpm run build:wasm:dwgs',
      inputs: [
        ...dwgsOscSrc.map(fileInput),
        fileInput('scripts/build-dwgs-osc.mjs'),
        fileInput('tools/check_dwgs_osc_module.mjs'),
        fileInput('tools/check_cpp_osc_module.mjs'),
        fileInput('emscripten/wasm_export_manifest.json'),
        fileInput(budgetRel),
      ],
      outputs: ['public/dwgs_osc.wasm'],
      toolchain: 'cargo',
    },
  ];
}

export function hashBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function hashFile(absPath) {
  return hashBuffer(fs.readFileSync(absPath));
}

/**
 * Stable content hash of mixed file/text inputs.
 * Missing files contribute a sentinel so a newly-added required file is a miss.
 */
export function hashInputs(repoRoot, inputs) {
  const hasher = crypto.createHash('sha256');
  const sorted = [...inputs].sort((a, b) => a.name.localeCompare(b.name));
  for (const input of sorted) {
    hasher.update(input.name);
    hasher.update('\0');
    if (input.kind === 'text') {
      hasher.update('text\0');
      hasher.update(input.text);
    } else {
      const abs = path.join(repoRoot, input.name);
      if (!exists(abs)) {
        hasher.update('missing\0');
      } else {
        hasher.update('file\0');
        hasher.update(fs.readFileSync(abs));
      }
    }
    hasher.update('\n');
  }
  return hasher.digest('hex');
}

export function missingOutputs(repoRoot, outputs) {
  return outputs.filter((rel) => !exists(path.join(repoRoot, rel)));
}

/**
 * @returns {{
 *   id: string,
 *   status: 'ok' | 'missing' | 'stale',
 *   rebuildCommand: string,
 *   inputHash: string,
 *   missingOutputs: string[],
 *   reason: string | null,
 * }}
 */
export function evaluateWorld(repoRoot, world, stamp = null) {
  const inputHash = hashInputs(repoRoot, world.inputs);
  const missing = missingOutputs(repoRoot, world.outputs);
  if (missing.length) {
    return {
      id: world.id,
      status: 'missing',
      rebuildCommand: world.rebuildCommand,
      inputHash,
      missingOutputs: missing,
      reason: `missing outputs: ${missing.join(', ')}`,
    };
  }
  if (!stamp || stamp.inputHash !== inputHash) {
    const reason = !stamp
      ? 'no previous stamp'
      : 'input hash changed';
    return {
      id: world.id,
      status: 'stale',
      rebuildCommand: world.rebuildCommand,
      inputHash,
      missingOutputs: [],
      reason,
    };
  }
  return {
    id: world.id,
    status: 'ok',
    rebuildCommand: world.rebuildCommand,
    inputHash,
    missingOutputs: [],
    reason: null,
  };
}

export function evaluateAll(repoRoot, worlds, stamps = {}) {
  return worlds.map((world) => evaluateWorld(repoRoot, world, stamps[world.id] ?? null));
}

export function formatPreflightReport(results) {
  const failed = results.filter((r) => r.status !== 'ok');
  if (failed.length === 0) {
    return `[check:native] OK — ${results.length} worlds match stamps and outputs.\n`;
  }
  const lines = [`[check:native] FAILED — ${failed.length} world(s) need a rebuild\n`];
  for (const r of failed) {
    lines.push(`[check:native] ${r.status}: ${r.id}`);
    if (r.reason) lines.push(`  reason: ${r.reason}`);
    lines.push(`  rebuild: ${r.rebuildCommand}`);
  }
  return `${lines.join('\n')}\n`;
}

export function readStamps(repoRoot) {
  const p = path.join(repoRoot, STAMP_REL);
  if (!exists(p)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return data.worlds ?? data;
  } catch {
    return {};
  }
}

export function writeStamps(repoRoot, worlds, results, extra = {}) {
  const dest = path.join(repoRoot, STAMP_REL);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const prev = readStamps(repoRoot);
  const next = { ...prev };
  for (const world of worlds) {
    const result = results.find((r) => r.id === world.id);
    if (result && result.status === 'ok') {
      next[world.id] = {
        inputHash: result.inputHash,
        rebuiltAt: extra.now ?? new Date().toISOString(),
        rebuildCommand: world.rebuildCommand,
      };
    }
  }
  fs.writeFileSync(
    dest,
    `${JSON.stringify({ schemaVersion: 1, worlds: next }, null, 2)}\n`,
    'utf8',
  );
}

/**
 * Every assembly/*.ts, emscripten *.{cpp,h,js,json,sh} (except tests/),
 * rust-audio/ and dwgs-audio/ source must be claimed.
 */
export function unclaimedNativeSources(repoRoot, worlds = defineWorlds(repoRoot)) {
  const claimed = new Set();
  for (const world of worlds) {
    for (const input of world.inputs) {
      if (input.kind === 'file') claimed.add(input.name);
    }
  }
  const required = [
    ...walkFiles(repoRoot, 'assembly'),
    ...walkFiles(repoRoot, 'emscripten', { excludeDirNames: new Set(['temp_build', 'tests']) })
      .filter((rel) => /\.(cpp|h|js|json|sh|a)$/.test(rel)),
    ...walkFiles(repoRoot, 'rust-audio', { excludeDirNames: new Set(['target', 'pkg']) }),
    ...walkFiles(repoRoot, 'dwgs-audio', { excludeDirNames: new Set(['target']) }),
  ];
  return required.filter((rel) => !claimed.has(rel));
}
