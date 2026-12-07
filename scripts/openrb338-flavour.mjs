/**
 * openrb-338 module bundling.
 *
 * The project is GPL-3.0-or-later, so the openrb-338 voices (GPL-3.0-only)
 * ship in the default build. The module is built by `pnpm run build:wasm:openrb338`
 * and bundled by the Vite plugin below. A private opt-out remains available via
 * HYPHON_OPENRB338=0 for local experiments that want the stub fallback.
 *
 * The plugin:
 *   - fails `vite build` up front when `openrb338/pkg/openrb338.wasm` is missing
 *     (the dev server warns and runs the stub instead; Vitest never needs it);
 *   - resolves `virtual:hyphon-openrb338-wasm` to the module's hashed asset URL
 *     when enabled;
 *   - sets `__HYPHON_OPENRB338__` so `isOpenrb338ModuleBundled()` is true;
 *   - writes the GPL-3.0 text and the openrb-338 notice into dist/.
 *
 * Plain JS (types in openrb338-flavour.d.mts) so check-release-dist.mjs and
 * the Vite config share the names.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadEnv } from 'vite';

/** The env var that can force the module off (`=0`) or on (`=1`). Default is on. */
export const OPENRB338_FLAVOUR_ENV = 'HYPHON_OPENRB338';
/** Where `pnpm run build:wasm:openrb338` writes the module (gitignored). */
export const OPENRB338_PKG_WASM = 'openrb338/pkg/openrb338.wasm';
/** The GPL-3.0 text in a dist that includes the module. */
export const OPENRB338_DIST_LICENSE = 'licenses/openrb338-GPL-3.0.txt';
/** Section appended to dist/THIRD_PARTY_NOTICES.md when the module ships. */
export const OPENRB338_NOTICE_SOURCE = 'openrb338/THIRD_PARTY_NOTICE.md';
/** Heading that marks the openrb-338 notice (check-release-dist looks for it). */
export const OPENRB338_NOTICE_HEADING = '## openrb-338 — TB-303 voice and PCF low-pass (GPL-3.0-only)';
/** The virtual module the main-thread loader imports its URL from. */
export const OPENRB338_VIRTUAL_ID = 'virtual:hyphon-openrb338-wasm';
/** The build-time define `isOpenrb338ModuleBundled()` reads. */
export const OPENRB338_DEFINE = '__HYPHON_OPENRB338__';

/** True unless the env explicitly disables the module. */
export function isOpenrb338Flavour(env = process.env) {
  return env[OPENRB338_FLAVOUR_ENV] !== '0';
}

/**
 * Resolve whether the module is included and its absolute path.
 * Throws when enabled and the module was never built.
 */
export function resolveOpenrb338Flavour({ env = process.env, root = process.cwd() } = {}) {
  if (!isOpenrb338Flavour(env)) return { enabled: false, wasmPath: null };
  const wasmPath = path.join(root, OPENRB338_PKG_WASM);
  if (!fs.existsSync(wasmPath)) {
    throw new Error(
      `openrb-338 module expected but ${OPENRB338_PKG_WASM} is missing.\n` +
        '  Build it first:  pnpm run build:wasm:openrb338\n' +
        `  Or set ${OPENRB338_FLAVOUR_ENV}=0 to omit it.`,
    );
  }
  return { enabled: true, wasmPath };
}

/**
 * Write the licence text and notice into `outDir`. Call after
 * THIRD_PARTY_NOTICES.md has been copied there.
 */
export function writeOpenrb338Notices(root, outDir) {
  const licenseOut = path.join(outDir, OPENRB338_DIST_LICENSE);
  fs.mkdirSync(path.dirname(licenseOut), { recursive: true });
  fs.copyFileSync(path.join(root, 'openrb338', 'LICENSE'), licenseOut);
  const notices = path.join(outDir, 'THIRD_PARTY_NOTICES.md');
  const section = fs.readFileSync(path.join(root, OPENRB338_NOTICE_SOURCE), 'utf8');
  const base = fs.existsSync(notices) ? fs.readFileSync(notices, 'utf8') : '# Third-party notices\n';
  fs.writeFileSync(notices, `${base.trimEnd()}\n\n---\n\n${section.trim()}\n`);
}

/**
 * The Vite plugin. Always answers the virtual module; when the module is
 * enabled it emits the hashed asset and defines the flag true. Under Vitest
 * the define is left out so tests can stub the global.
 *
 * A private development build that names the module with
 * `VITE_OPENRB338_WASM_URL` also gets the flag, so the voices load it; it
 * bundles nothing and writes no notices.
 */
export function hyphonOpenrb338Plugin({ env = process.env, root } = {}) {
  let flavour = { enabled: false, wasmPath: null };
  let resolvedRoot = root ?? process.cwd();
  let outDir = null;
  let isBuild = false;
  const resolvedId = `\0${OPENRB338_VIRTUAL_ID}`;
  return {
    name: 'hyphon-openrb338',
    config(_config, { command, mode }) {
      isBuild = command === 'build';
      resolvedRoot = root ?? _config.root ?? process.cwd();
      // Vitest never bundles the module (tests stub the define), so it must not
      // need it built: a fresh checkout runs `pnpm test` without cargo.
      if (env.VITEST) return undefined;
      try {
        flavour = resolveOpenrb338Flavour({ env, root: resolvedRoot });
      } catch (e) {
        // A release build must carry the module: fail with the command to run.
        if (isBuild) throw e;
        // The dev server plays the stub instead (stock Open303, reported).
        console.warn(`[hyphon-openrb338] ${e instanceof Error ? e.message : String(e)}\n  The dev server runs without it: openrb voices fall back to Stock Open303.`);
        flavour = { enabled: false, wasmPath: null };
      }
      const devUrl = (env.VITE_OPENRB338_WASM_URL ?? loadEnv(mode, resolvedRoot, 'VITE_').VITE_OPENRB338_WASM_URL ?? '').trim();
      return { define: { [OPENRB338_DEFINE]: JSON.stringify(flavour.enabled || devUrl.length > 0) } };
    },
    configResolved(config) {
      outDir = path.isAbsolute(config.build.outDir)
        ? config.build.outDir
        : path.join(config.root, config.build.outDir);
    },
    resolveId(id) {
      return id === OPENRB338_VIRTUAL_ID ? resolvedId : undefined;
    },
    load(id) {
      if (id !== resolvedId) return undefined;
      if (!flavour.enabled) return 'export default null;\n';
      // `?url`: Vite serves it in dev and emits a hashed asset in the build.
      return `import url from ${JSON.stringify(`${flavour.wasmPath}?url`)};\nexport default url;\n`;
    },
    closeBundle: {
      // After hyphon-third-party-notices has copied THIRD_PARTY_NOTICES.md.
      order: 'post',
      sequential: true,
      handler() {
        if (!isBuild || !flavour.enabled || !outDir || !fs.existsSync(outDir)) return;
        writeOpenrb338Notices(resolvedRoot, outDir);
      },
    },
  };
}
