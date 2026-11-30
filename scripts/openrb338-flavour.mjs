/**
 * The `HYPHON_OPENRB338` build flavour (#1727): the only way `openrb338.wasm`
 * (GPL-3.0-only) gets into a Hyphon bundle.
 *
 *   HYPHON_OPENRB338=1 pnpm run build      # flavour: module + licence + notice in dist/
 *   pnpm run build                         # default: none of them, and check-release-dist enforces it
 *
 * Nothing sets the flag by default — not `build`, `build:release`, `deploy`
 * or any CI job — and deploy.py refuses a dist that carries the module.
 * Publishing a flavour build waits on the licence decision
 * (docs/audio-engine/openrb338-licensing.md).
 *
 * With the flag, the Vite plugin below:
 *   - fails the build up front when `openrb338/pkg/openrb338.wasm` is missing;
 *   - resolves `virtual:hyphon-openrb338-wasm` to the module's hashed asset URL
 *     (default build: `null`, so the file is never emitted or fetched);
 *   - sets `__HYPHON_OPENRB338__` to true for the main thread and every worker
 *     and AudioWorklet bundle (`isOpenrb338ModuleBundled()` reads it);
 *   - writes the GPL-3.0 text and the openrb-338 notice into dist/.
 *
 * Plain JS (types in openrb338-flavour.d.mts) so check-release-dist.mjs and
 * the Vite config share the names.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadEnv } from 'vite';

/** The env var that turns the flavour on. Only the exact value `1` does. */
export const OPENRB338_FLAVOUR_ENV = 'HYPHON_OPENRB338';
/** Where `pnpm run build:wasm:openrb338` writes the module (gitignored). */
export const OPENRB338_PKG_WASM = 'openrb338/pkg/openrb338.wasm';
/** The GPL-3.0 text in a flavour dist. */
export const OPENRB338_DIST_LICENSE = 'licenses/openrb338-GPL-3.0.txt';
/** Section appended to dist/THIRD_PARTY_NOTICES.md in a flavour dist. */
export const OPENRB338_NOTICE_SOURCE = 'openrb338/THIRD_PARTY_NOTICE.md';
/** Heading that marks the openrb-338 notice (check-release-dist looks for it). */
export const OPENRB338_NOTICE_HEADING = '## openrb-338 — TB-303 voice and PCF low-pass (GPL-3.0-only)';
/** The virtual module the main-thread loader imports its URL from. */
export const OPENRB338_VIRTUAL_ID = 'virtual:hyphon-openrb338-wasm';
/** The build-time define `isOpenrb338ModuleBundled()` reads. */
export const OPENRB338_DEFINE = '__HYPHON_OPENRB338__';

/** True when `env` asks for the flavour. */
export function isOpenrb338Flavour(env = process.env) {
  return env[OPENRB338_FLAVOUR_ENV] === '1';
}

/**
 * The flavour this build is, with the module's absolute path when it is on.
 * Throws, with the command to run, when the flavour is on and the module was
 * never built.
 */
export function resolveOpenrb338Flavour({ env = process.env, root = process.cwd() } = {}) {
  if (!isOpenrb338Flavour(env)) return { enabled: false, wasmPath: null };
  const wasmPath = path.join(root, OPENRB338_PKG_WASM);
  if (!fs.existsSync(wasmPath)) {
    throw new Error(
      `${OPENRB338_FLAVOUR_ENV}=1 but ${OPENRB338_PKG_WASM} is missing.\n` +
        '  Build it first:  pnpm run build:wasm:openrb338\n' +
        `  Or unset ${OPENRB338_FLAVOUR_ENV} for the default build (no openrb-338 module).`,
    );
  }
  return { enabled: true, wasmPath };
}

/**
 * Write the flavour's licence text and notice into `outDir`. Call after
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
 * The Vite plugin. In the default build it only answers the virtual module
 * with `null` and defines the flag false; it never touches openrb338/.
 * Under Vitest the define is left out, so tests can stub the global.
 *
 * A private development build that names the module with
 * `VITE_OPENRB338_WASM_URL` (docs/audio-engine/openrb-lowpass.md) also gets
 * the flag, so the voices load it; it bundles nothing and writes no notices.
 */
export function hyphonOpenrb338Plugin({ env = process.env, root } = {}) {
  let flavour = { enabled: false, wasmPath: null };
  let resolvedRoot = root ?? process.cwd();
  let outDir = null;
  let isBuild = false;
  const resolvedId = `\0${OPENRB338_VIRTUAL_ID}`;
  return {
    name: 'hyphon-openrb338-flavour',
    config(_config, { command, mode }) {
      isBuild = command === 'build';
      resolvedRoot = root ?? _config.root ?? process.cwd();
      flavour = resolveOpenrb338Flavour({ env, root: resolvedRoot });
      if (env.VITEST) return undefined;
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
