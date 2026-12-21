#!/usr/bin/env node
/**
 * The release chain, written once.
 *
 *   node scripts/release.mjs              # build:release         (rebuild every native world)
 *   node scripts/release.mjs --changed    # build:release:changed (rebuild stale/missing worlds only)
 *
 * The two modes differ in exactly one step (build:native vs build:native:changed);
 * everything after it is shared. Each step runs with the repo root as cwd and the
 * chain stops at the first failure.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MT_GLUE = ['--glue', 'public/hyphon_native.js', '--wasm', 'public/hyphon_native.wasm'];
const ST_GLUE = [
  '--skip-modules',
  '--map', 'public/hyphon_wasm_export_map.st.json',
  '--glue', 'public/hyphon_native.st.js',
  '--wasm', 'public/hyphon_native.st.wasm',
];

/** @param {{ changed?: boolean }} [opts] @returns {string[][]} argv per step */
export function releaseSteps({ changed = false } = {}) {
  const checkExports = (args) => ['node', 'tools/check_wasm_export_map.mjs', '--require-artifacts', ...args];
  return [
    ['pnpm', 'run', changed ? 'build:native:changed' : 'build:native'],
    // openrb-338 (GPL-3.0-only) is bundled by default; it is not part of build:native.
    ['pnpm', 'run', 'build:wasm:openrb338'],
    // Both threading profiles: the linked wasm is re-checked, not only the glue.
    checkExports(MT_GLUE),
    checkExports(ST_GLUE),
    ['pnpm', 'run', 'vendor:pyodide'],
    ['pnpm', 'run', 'build:web'],
    ['node', 'scripts/write-native-manifest.mjs', '--out', 'dist/native-artifacts.json'],
    ['node', 'scripts/check-release-dist.mjs'],
  ];
}

function main(argv) {
  let changed = false;
  for (const a of argv) {
    if (a === '--changed') changed = true;
    else {
      console.error(`Unknown argument: ${a}`);
      return 2;
    }
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const [cmd, ...args] of releaseSteps({ changed })) {
    console.log(`\n[release] $ ${[cmd, ...args].join(' ')}\n`);
    const result = spawnSync(cmd, args, {
      cwd: repoRoot,
      stdio: 'inherit',
      env: process.env,
      shell: process.platform === 'win32',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      console.error(`[release] step failed (exit ${result.status}): ${[cmd, ...args].join(' ')}`);
      return result.status ?? 1;
    }
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
