/**
 * The HYPHON_OPENRB338 build flavour (#1727): off unless asked for, a clear
 * failure when the module was never built, and the notices it writes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Plugin } from 'vite';
import {
    OPENRB338_DIST_LICENSE,
    OPENRB338_NOTICE_HEADING,
    OPENRB338_VIRTUAL_ID,
    hyphonOpenrb338Plugin,
    isOpenrb338Flavour,
    resolveOpenrb338Flavour,
    writeOpenrb338Notices,
} from '../../scripts/openrb338-flavour.mjs';

const ROOT = resolve(__dirname, '../..');
const dirs: string[] = [];

function tempRoot(withWasm: boolean): string {
    const dir = mkdtempSync(join(tmpdir(), 'openrb338-flavour-'));
    dirs.push(dir);
    if (withWasm) {
        mkdirSync(join(dir, 'openrb338', 'pkg'), { recursive: true });
        writeFileSync(join(dir, 'openrb338', 'pkg', 'openrb338.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    }
    return dir;
}

type Hook = (...args: unknown[]) => unknown;
const hook = (plugin: Plugin, name: keyof Plugin): Hook => {
    const h = plugin[name] as Hook | { handler: Hook };
    return typeof h === 'function' ? h : h.handler;
};

afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('HYPHON_OPENRB338 flavour', () => {
    it('is off unless the env var is exactly 1', () => {
        expect(isOpenrb338Flavour({})).toBe(false);
        expect(isOpenrb338Flavour({ HYPHON_OPENRB338: '0' })).toBe(false);
        expect(isOpenrb338Flavour({ HYPHON_OPENRB338: 'true' })).toBe(false);
        expect(isOpenrb338Flavour({ HYPHON_OPENRB338: '1' })).toBe(true);
    });

    it('does not look for the module in the default build', () => {
        expect(resolveOpenrb338Flavour({ env: {}, root: tempRoot(false) })).toEqual({ enabled: false, wasmPath: null });
    });

    it('fails with the command to run when the module was never built', () => {
        expect(() => resolveOpenrb338Flavour({ env: { HYPHON_OPENRB338: '1' }, root: tempRoot(false) }))
            .toThrow(/openrb338\/pkg\/openrb338\.wasm is missing[\s\S]*pnpm run build:wasm:openrb338/);
    });

    it('resolves the built module', () => {
        const root = tempRoot(true);
        expect(resolveOpenrb338Flavour({ env: { HYPHON_OPENRB338: '1' }, root }))
            .toEqual({ enabled: true, wasmPath: join(root, 'openrb338', 'pkg', 'openrb338.wasm') });
    });

    it('answers the virtual module with null and defines the flag false by default', () => {
        const plugin = hyphonOpenrb338Plugin({ env: {}, root: tempRoot(false) });
        const config = hook(plugin, 'config')({}, { command: 'build', mode: 'production' }) as { define: Record<string, string> };
        expect(config.define.__HYPHON_OPENRB338__).toBe('false');
        const id = hook(plugin, 'resolveId')(OPENRB338_VIRTUAL_ID) as string;
        expect(hook(plugin, 'load')(id)).toBe('export default null;\n');
    });

    it('points the virtual module at the built file and defines the flag true in the flavour', () => {
        const root = tempRoot(true);
        const plugin = hyphonOpenrb338Plugin({ env: { HYPHON_OPENRB338: '1' }, root });
        const config = hook(plugin, 'config')({}, { command: 'build', mode: 'production' }) as { define: Record<string, string> };
        expect(config.define.__HYPHON_OPENRB338__).toBe('true');
        const id = hook(plugin, 'resolveId')(OPENRB338_VIRTUAL_ID) as string;
        expect(hook(plugin, 'load')(id)).toContain(`${join(root, 'openrb338', 'pkg', 'openrb338.wasm')}?url`);
    });

    it('fails the build at config time when the flavour has no module', () => {
        const plugin = hyphonOpenrb338Plugin({ env: { HYPHON_OPENRB338: '1' }, root: tempRoot(false) });
        expect(() => hook(plugin, 'config')({}, { command: 'build', mode: 'production' })).toThrow(/pnpm run build:wasm:openrb338/);
    });

    it('a dev module URL enables the flag without bundling anything', () => {
        const plugin = hyphonOpenrb338Plugin({ env: { VITE_OPENRB338_WASM_URL: '/@fs/x/openrb338.wasm' }, root: tempRoot(false) });
        const config = hook(plugin, 'config')({}, { command: 'serve', mode: 'development' }) as { define: Record<string, string> };
        expect(config.define.__HYPHON_OPENRB338__).toBe('true');
        const id = hook(plugin, 'resolveId')(OPENRB338_VIRTUAL_ID) as string;
        expect(hook(plugin, 'load')(id)).toBe('export default null;\n');
    });

    it('writes the GPL-3.0 text and appends the notice', () => {
        const out = mkdtempSync(join(tmpdir(), 'openrb338-dist-'));
        dirs.push(out);
        writeFileSync(join(out, 'THIRD_PARTY_NOTICES.md'), '# Third-party notices\n\nMIT stuff\n');
        writeOpenrb338Notices(ROOT, out);
        expect(existsSync(join(out, OPENRB338_DIST_LICENSE))).toBe(true);
        expect(readFileSync(join(out, OPENRB338_DIST_LICENSE), 'utf8')).toContain('GNU GENERAL PUBLIC LICENSE');
        const notices = readFileSync(join(out, 'THIRD_PARTY_NOTICES.md'), 'utf8');
        expect(notices).toContain('MIT stuff');
        expect(notices).toContain(OPENRB338_NOTICE_HEADING);
        expect(notices).toContain('88a1770c645a8d29688f4941ed5672e81d1f8cf7');
    });

    it('keeps the notice heading in sync with the notice file', () => {
        expect(readFileSync(join(ROOT, 'openrb338', 'THIRD_PARTY_NOTICE.md'), 'utf8').startsWith(OPENRB338_NOTICE_HEADING)).toBe(true);
    });

    it('is not set by any default script', () => {
        const scripts = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
        const setters = Object.entries(scripts).filter(([, cmd]) => /HYPHON_OPENRB338=1/.test(cmd)).map(([name]) => name);
        expect(setters).toEqual(['build:release:openrb338']);
    });
});
