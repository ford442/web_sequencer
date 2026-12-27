#!/usr/bin/env node
/**
 * Write native-artifacts.json (cache + optional dist copy).
 *
 *   node scripts/write-native-manifest.mjs
 *   node scripts/write-native-manifest.mjs --out dist/native-artifacts.json
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CACHE_MANIFEST_REL,
  defaultRepoRoot,
  defineWorlds,
  hashFile,
  loadMemoryBudget,
} from './native-worlds.mjs';

const SCHEMA_VERSION = 1;

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function toolVersion(repoRoot, cmd, args) {
  try {
    // RUSTUP_AUTO_INSTALL=0: asking for a version must never download a compiler.
    // In rust-audio/ a bare `rustc --version` made rustup fetch the pinned
    // toolchain when it was missing, which took the unit tier past its timeout (#1811).
    const r = spawnSync(cmd, args, {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, RUSTUP_AUTO_INSTALL: '0' },
    });
    if (r.status !== 0) return null;
    const line = (r.stdout || r.stderr || '').trim().split('\n')[0];
    return line || null;
  } catch {
    return null;
  }
}

/**
 * emcc is usually not on PATH of the node process that writes the manifest (the
 * build scripts source emscripten/toolchain_env.sh in their own bash), so resolve
 * it the same way they do: through the pin-checking helper.
 */
function pinnedEmccVersion(repoRoot) {
  try {
    const r = spawnSync(
      'bash',
      ['-c', 'source emscripten/toolchain_env.sh >/dev/null 2>&1 && emcc -dumpversion'],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    if (r.status !== 0) return null;
    return r.stdout.trim().split('\n').pop() || null;
  } catch {
    return null;
  }
}

function gitRev(repoRoot, dir = '.') {
  try {
    const r = spawnSync('git', ['-C', path.join(repoRoot, dir), 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    });
    if (r.status !== 0) return null;
    return r.stdout.trim();
  } catch {
    return null;
  }
}

/** hyphon_native.st.* — the single-threaded emcc profile. */
function isHyphonSt(world, rel) {
  return world.world === 'emcc' && /\.st\.(js|wasm|json)$/.test(rel);
}

function artifactMeta(rel, world) {
  if (isHyphonSt(world, rel)) return { threaded: false, requiresCoopCoep: false };
  // No AssemblyScript module is built with threads (#1596 follow-up P5).
  const threaded = world.world === 'emcc';
  const requiresCoopCoep = world.world === 'emcc';
  return { threaded, requiresCoopCoep };
}

function memoryFor(world, budget, rel) {
  if (isHyphonSt(world, rel)) {
    // Fixed memory (ALLOW_MEMORY_GROWTH=0): the maximum IS the initial size.
    return {
      initialMb: budget.hyphonNativeSt.initialMemoryMb,
      maximumMb: budget.hyphonNativeSt.initialMemoryMb,
      stackMb: budget.hyphonNativeSt.stackSizeMb,
      pthreadPoolSize: 0,
    };
  }
  if (world.world === 'emcc') {
    return {
      initialMb: budget.hyphonNative.initialMemoryMb,
      maximumMb: budget.hyphonNative.initialMemoryMb,
      stackMb: budget.hyphonNative.stackSizeMb,
      pthreadPoolSize: budget.hyphonNative.pthreadPoolSize,
    };
  }
  if (world.world === 'rubberband') {
    // Owns its memory (not imported by the worklet), and NO_THREADING: no pool.
    // Fixed (ALLOW_MEMORY_GROWTH=0) like the voice module: maximum == initial.
    return {
      initialMb: budget.rubberband.initialMemoryMb,
      maximumMb: budget.rubberband.initialMemoryMb,
      stackMb: budget.rubberband.stackSizeMb,
      pthreadPoolSize: 0,
    };
  }
  if (world.world === 'mixbus') {
    // Fixed memory (ALLOW_MEMORY_GROWTH=0): the maximum IS the initial size.
    return {
      initialMb: budget.mixBus.initialMemoryMb,
      maximumMb: budget.mixBus.initialMemoryMb,
      stackMb: budget.mixBus.stackSizeMb,
      pthreadPoolSize: 0,
    };
  }
  if (world.world === 'cpposc') {
    // STANDALONE_WASM, fixed (ALLOW_MEMORY_GROWTH=0): the maximum IS the initial size.
    const mb = (budget.cppOsc.initialMemoryPages * budget.pageSizeBytes) / (1024 * 1024);
    return {
      initialMb: mb,
      maximumMb: mb,
      stackMb: budget.cppOsc.stackSizeBytes / (1024 * 1024),
      pthreadPoolSize: 0,
    };
  }
  if (world.world === 'rust' || world.world === 'dwgs') {
    // Owns a fixed, unshared memory (wasm-ld --initial-memory = --max-memory).
    const section = world.world === 'rust' ? budget.rustOsc : budget.dwgsOsc;
    const mb = (section.initialMemoryPages * budget.pageSizeBytes) / (1024 * 1024);
    return {
      initialMb: mb,
      maximumMb: mb,
      stackMb: section.stackSizeBytes / (1024 * 1024),
      pthreadPoolSize: 0,
    };
  }
  return null;
}

function linkFlagsFor(world, rel, budget) {
  if (world.world === 'mixbus' || world.world === 'cpposc') return ['STANDALONE_WASM=1', 'ALLOW_MEMORY_GROWTH=0'];
  if (isHyphonSt(world, rel)) return ['IMPORTED_MEMORY=1', 'ALLOW_MEMORY_GROWTH=0'];
  if (world.world === 'emcc') return ['-pthread', 'ALLOW_MEMORY_GROWTH=0'];
  if (world.world === 'rust') {
    // Same flags scripts/build-rust-osc.mjs passes (fixed memory: max == initial).
    const bytes = budget.rustOsc.initialMemoryPages * budget.pageSizeBytes;
    return ['target-feature=+simd128', `--initial-memory=${bytes}`, `--max-memory=${bytes}`];
  }
  if (world.world === 'dwgs') {
    // Same flags scripts/build-dwgs-osc.mjs passes: scalar, fixed memory.
    const bytes = budget.dwgsOsc.initialMemoryPages * budget.pageSizeBytes;
    return [`--initial-memory=${bytes}`, `--max-memory=${bytes}`];
  }
  // rubberband: no worklet-loaded module grows its memory (AGENTS.md).
  return ['ALLOW_MEMORY_GROWTH=0'];
}

function probeToolchains(repoRoot, pkg) {
  return {
    emcc: toolVersion(repoRoot, 'emcc', ['-dumpversion']) ??
      toolVersion(repoRoot, 'emcc', ['--version']) ??
      pinnedEmccVersion(repoRoot),
    // Asked inside the crate: rust-audio/rust-toolchain.toml picks the compiler there.
    rustc: toolVersion(path.join(repoRoot, 'rust-audio'), 'rustc', ['--version']),
    asc: pkg.devDependencies?.assemblyscript ?? null,
    node: process.version,
  };
}

/**
 * @param {{ repoRoot?: string, profile?: string, toolchains?: Record<string, string | null> }} [opts]
 *   `toolchains` replaces the probed versions, so a caller that only wants the
 *   artifact list (the unit tests) starts no compiler.
 */
export function buildNativeManifest({ repoRoot = defaultRepoRoot(), profile = 'release', toolchains } = {}) {
  const worlds = defineWorlds(repoRoot);
  const budget = loadMemoryBudget(repoRoot);
  const artifacts = [];

  for (const world of worlds) {
    for (const rel of world.outputs) {
      const abs = path.join(repoRoot, rel);
      if (!exists(abs)) continue;
      const stat = fs.statSync(abs);
      const { threaded, requiresCoopCoep } = artifactMeta(rel, world);
      artifacts.push({
        id: path.posix.basename(rel),
        path: rel,
        sha256: hashFile(abs),
        bytes: stat.size,
        world: world.id,
        profile,
        threaded,
        requiresCoopCoep,
        memory: memoryFor(world, budget, rel),
        linkFlags: linkFlagsFor(world, rel, budget),
      });
    }
  }

  const exportMapRel = 'public/hyphon_wasm_export_map.json';
  const exportManifestRel = 'emscripten/wasm_export_manifest.json';
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    profile,
    toolchains: toolchains ?? probeToolchains(repoRoot, pkg),
    sources: {
      gitHead: gitRev(repoRoot, '.'),
    },
    exportContract: {
      mapPath: exportMapRel,
      mapSha256: exists(path.join(repoRoot, exportMapRel))
        ? hashFile(path.join(repoRoot, exportMapRel))
        : null,
      manifestSha256: exists(path.join(repoRoot, exportManifestRel))
        ? hashFile(path.join(repoRoot, exportManifestRel))
        : null,
    },
    artifacts,
  };
}

export function validateNativeManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') {
    return ['manifest is not an object'];
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  }
  if (!manifest.exportContract || typeof manifest.exportContract !== 'object') {
    errors.push('exportContract missing');
  }
  if (!Array.isArray(manifest.artifacts)) {
    errors.push('artifacts must be an array');
  } else {
    const seen = new Set();
    for (const art of manifest.artifacts) {
      for (const key of ['id', 'path', 'sha256', 'bytes', 'world']) {
        if (art[key] === undefined || art[key] === null || art[key] === '') {
          errors.push(`artifact missing ${key}`);
        }
      }
      const key = `${art.world}:${art.path}`;
      if (seen.has(key)) errors.push(`duplicate artifact ${key}`);
      seen.add(key);
    }
  }
  return errors;
}

export function writeNativeManifest({
  repoRoot = defaultRepoRoot(),
  profile = 'release',
  extraOut = null,
} = {}) {
  const manifest = buildNativeManifest({ repoRoot, profile });
  const errors = validateNativeManifest(manifest);
  if (errors.length) {
    throw new Error(`native-artifacts.json invalid:\n  ${errors.join('\n  ')}`);
  }
  const cachePath = path.join(repoRoot, CACHE_MANIFEST_REL);
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  fs.writeFileSync(cachePath, json, 'utf8');
  if (extraOut) {
    const dest = path.isAbsolute(extraOut) ? extraOut : path.join(repoRoot, extraOut);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, json, 'utf8');
  }
  return manifest;
}

const invokedDirectly = process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  let extraOut = null;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--out') {
      extraOut = process.argv[i + 1];
      i += 1;
    }
  }
  const manifest = writeNativeManifest({ extraOut });
  console.log(
    `[native-artifacts] wrote ${CACHE_MANIFEST_REL}` +
      (extraOut ? ` and ${extraOut}` : '') +
      ` (${manifest.artifacts.length} artifacts).`,
  );
}
