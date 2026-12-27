/// <reference types="vitest" />
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { defineConfig, mergeConfig, type TestUserConfig } from 'vitest/config';
import type { Plugin, ResolvedConfig } from 'vite';
import unitTestConfig from './vitest.unit.config.ts';
import { vitestSharedConfig } from './vitest.shared.ts';
import { hyphonOpenrb338Plugin } from './scripts/openrb338-flavour.mjs';
import { hyphonPackJsonPlugin } from './scripts/pack-json.mjs';
import { hyphonShaderStringsPlugin } from './scripts/shader-strings.mjs';

/**
 * Emits dist/precache-manifest.json — the list of hashed shell files
 * public/sw.js precaches at install — and stamps a build id into the copy
 * of public/sw.js that ships in dist/, so the browser's service-worker
 * update check (a byte-diff of sw.js itself) actually notices a new
 * release even though sw.js's logic never needs to change between builds.
 *
 * See docs/deployment/ADR_PWA_SERVICE_WORKER_COEP.md for the caching policy
 * this encodes (which asset classes are eagerly precached vs. cached
 * opportunistically at runtime vs. never cached at all).
 */
function hyphonPrecacheManifestPlugin(): Plugin {
  let resolved: ResolvedConfig;
  return {
    name: 'hyphon-precache-manifest',
    apply: 'build',
    configResolved(config) {
      resolved = config;
    },
    closeBundle() {
      const outDir = path.isAbsolute(resolved.build.outDir)
        ? resolved.build.outDir
        : path.join(resolved.root, resolved.build.outDir);
      if (!fs.existsSync(outDir)) return;

      // What is precached: everything the boot path needs offline, hashed or
      // not. The page's first load is never controlled by the worker (it only
      // claims the page after install), so anything the page fetches during
      // that load — hyphon_native*, rubberband.wasm, the default oscillator
      // WAVs, osc/ art, the vowel pack, the WASM export maps — never went
      // through sw.js's runtime cache-first path, and a second, offline load
      // found those entries missing (engines silently dropping to their JS
      // fallbacks, #1659). Precaching them by manifest is deterministic and
      // atomic with install; the whole set is ~3 MB.
      //
      // What is not: the vendored Pyodide runtime (~76 MB, only the on-demand
      // Python path touches it) and anything over PRECACHE_MAX_BYTES (the
      // bundled onnxruntime-web wasm, ~24 MB, is never fetched same-origin).
      // Those stay opportunistic: sw.js caches them the first time a
      // controlled page asks for them.
      const PRECACHE_MAX_BYTES = 2 * 1024 * 1024;
      const neverPrecache = [/(^|\/)pyodide\//, /(^|\/)native-artifacts\.json$/];
      const shellExts = new Set([
        '.js', '.css', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif', '.woff', '.woff2',
        '.wasm', '.wav', '.mp3', '.json',
      ]);
      const skipNames = new Set(['index.html', 'manifest.webmanifest', 'sw.js', 'precache-manifest.json']);

      function walk(dir: string, base = ''): string[] {
        const out: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          const rel = base ? `${base}/${entry.name}` : entry.name;
          if (entry.isDirectory()) out.push(...walk(full, rel));
          else out.push(rel);
        }
        return out;
      }

      const shell = ['./', './index.html', './manifest.webmanifest', './precache-manifest.json'];
      const tooLarge: string[] = [];
      for (const rel of walk(outDir)) {
        if (rel.endsWith('.map') || skipNames.has(path.basename(rel))) continue;
        if (!shellExts.has(path.extname(rel))) continue;
        if (neverPrecache.some((re) => re.test(rel))) continue;
        if (fs.statSync(path.join(outDir, rel)).size > PRECACHE_MAX_BYTES) {
          tooLarge.push(rel);
          continue;
        }
        shell.push(`./${rel}`);
      }
      if (tooLarge.length > 0) {
        resolved.logger.info(`[precache] left to the runtime cache (over ${PRECACHE_MAX_BYTES} B): ${tooLarge.join(', ')}`);
      }

      const manifestBody = { generatedAt: Date.now(), shell };
      const version = crypto.createHash('sha256').update(JSON.stringify(manifestBody)).digest('hex').slice(0, 16);
      fs.writeFileSync(
        path.join(outDir, 'precache-manifest.json'),
        JSON.stringify({ version, ...manifestBody }, null, 2),
      );

      const swSrcPath = path.join(resolved.root, 'public', 'sw.js');
      if (fs.existsSync(swSrcPath)) {
        const stamped = fs.readFileSync(swSrcPath, 'utf8').replace('__HYPHON_BUILD_ID__', version);
        fs.writeFileSync(path.join(outDir, 'sw.js'), stamped);
      }
    },
  };
}

/**
 * Copies THIRD_PARTY_NOTICES.md into dist/: the MIT notice of the vendored
 * Plaits / stmlib code (the macro engine) has to ship with the build, and
 * scripts/check-release-dist.mjs fails a bundle without it.
 */
function hyphonThirdPartyNoticesPlugin(): Plugin {
  let resolved: ResolvedConfig;
  return {
    name: 'hyphon-third-party-notices',
    apply: 'build',
    configResolved(config) {
      resolved = config;
    },
    closeBundle() {
      const outDir = path.isAbsolute(resolved.build.outDir)
        ? resolved.build.outDir
        : path.join(resolved.root, resolved.build.outDir);
      const src = path.join(resolved.root, 'THIRD_PARTY_NOTICES.md');
      if (fs.existsSync(outDir) && fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(outDir, 'THIRD_PARTY_NOTICES.md'));
      }
    },
  };
}

/**
 * Stops `vite build` up front, with the exact command to run, when the generated
 * native artifacts it imports (src/wasm/*.wasm, public/hyphon_native*.wasm, ...) are
 * absent — instead of failing later with opaque UNRESOLVED_IMPORT errors.
 * The logic lives in scripts/check-build-prereqs.mjs so `pnpm run build:web` and
 * a bare `vite build` give the same answer.
 */
function hyphonBuildPrereqsPlugin(): Plugin {
  return {
    name: 'hyphon-build-prereqs',
    apply: 'build',
    buildStart() {
      const script = path.join(import.meta.dirname, 'scripts', 'check-build-prereqs.mjs');
      const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
      if (result.status !== 0) {
        this.error(`\n${result.stderr || result.stdout || 'build prerequisites missing'}`);
      }
    },
  };
}

export default mergeConfig(
  vitestSharedConfig,
  defineConfig({
    plugins: [
      hyphonBuildPrereqsPlugin(),
      hyphonOpenrb338Plugin(),
      hyphonPrecacheManifestPlugin(),
      hyphonThirdPartyNoticesPlugin(),
      hyphonShaderStringsPlugin(),
      hyphonPackJsonPlugin(),
    ],
    server: {
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
      },
      watch: {
        ignored: ['**/emsdk/**'],
      },
    },
    preview: {
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
      },
    },
    build: {
      rolldownOptions: {
        external: ['loader.mjs'],
        output: {
          // react/react-dom change far less often than app code, so pin them to
          // their own chunk for long-term browser caching across deploys.
          // three.js, the RBS importer/exporter and XM export are reachable only
          // via dynamic import() — Studio3D and the route-split modals in
          // App.tsx — so the bundler's default code-splitting already isolates
          // them and they need no group here. onnxruntime-web is equally
          // async-only (src/services/ortRuntime.ts) but IS named, because a
          // stable chunk name is what dist-budget.json needs to hold it to a
          // size. Naming a chunk assigns it an identity; it does not make it
          // eager. Keep the group set small: over-eager grouping makes caching
          // worse, because one transitive patch invalidates a shared chunk.
          //
          // These groups apply to the main build only. Workers and AudioWorklets
          // (`?worker&url`) are separate builds configured by `worker` in
          // vitest.shared.ts, and check-release-dist.mjs asserts each worklet
          // still ships as one self-contained chunk.
          codeSplitting: {
            groups: [
              {
                name: 'vendor-react',
                test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              },
              // Naming ORT's chunk does not make it eager — every consumer
              // reaches it through a dynamic import() in
              // src/services/ortRuntime.ts. check-release-dist.mjs asserts it
              // stays out of the entry graph.
              {
                name: 'vendor-onnx',
                test: /[\\/]node_modules[\\/]onnxruntime-web[\\/]/,
              },
            ],
          },
        },
      },
      sourcemap:
        process.env.HYPHON_SOURCEMAP === 'hidden'
          ? 'hidden'
          : process.env.HYPHON_SOURCEMAP === '1',
      outDir: 'dist',
    },
    test: (unitTestConfig as { test?: TestUserConfig }).test,
  }),
);
