/**
 * openrb-338 bundling (#1727, #1730): on by default (the project is
 * GPL-3.0-or-later), off with HYPHON_OPENRB338=0, a clear build failure when
 * the module was never built, and the notices it writes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Plugin } from 'vite';
import { releaseSteps } from '../../scripts/release.mjs';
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
    const STUB = { HYPHON_OPENRB338: '0' };

    it('is on unless the env var is exactly 0', () => {
        expect(isOpenrb338Flavour({})).toBe(true);
        expect(isOpenrb338Flavour({ HYPHON_OPENRB338: '1' })).toBe(true);
        expect(isOpenrb338Flavour({ HYPHON_OPENRB338: 'false' })).toBe(true);
        expect(isOpenrb338Flavour(STUB)).toBe(false);
    });

    it('does not look for the module in a stub build', () => {
        expect(resolveOpenrb338Flavour({ env: STUB, root: tempRoot(false) })).toEqual({ enabled: false, wasmPath: null });
    });

    it('fails with the command to run when the module was never built', () => {
        expect(() => resolveOpenrb338Flavour({ env: {}, root: tempRoot(false) }))
            .toThrow(/openrb338\/pkg\/openrb338\.wasm is missing[\s\S]*pnpm run build:wasm:openrb338/);
    });

    it('resolves the built module', () => {
        const root = tempRoot(true);
        expect(resolveOpenrb338Flavour({ env: {}, root }))
            .toEqual({ enabled: true, wasmPath: join(root, 'openrb338', 'pkg', 'openrb338.wasm') });
    });

    it('answers the virtual module with null and defines the flag false in a stub build', () => {
        const plugin = hyphonOpenrb338Plugin({ env: STUB, root: tempRoot(false) });
        const config = hook(plugin, 'config')({}, { command: 'build', mode: 'production' }) as { define: Record<string, string> };
        expect(config.define.__HYPHON_OPENRB338__).toBe('false');
        const id = hook(plugin, 'resolveId')(OPENRB338_VIRTUAL_ID) as string;
        expect(hook(plugin, 'load')(id)).toBe('export default null;\n');
    });

    it('points the virtual module at the built file and defines the flag true by default', () => {
        const root = tempRoot(true);
        const plugin = hyphonOpenrb338Plugin({ env: {}, root });
        const config = hook(plugin, 'config')({}, { command: 'build', mode: 'production' }) as { define: Record<string, string> };
        expect(config.define.__HYPHON_OPENRB338__).toBe('true');
        const id = hook(plugin, 'resolveId')(OPENRB338_VIRTUAL_ID) as string;
        expect(hook(plugin, 'load')(id)).toContain(`${join(root, 'openrb338', 'pkg', 'openrb338.wasm')}?url`);
    });

    it('fails the build at config time when the module was never built', () => {
        const plugin = hyphonOpenrb338Plugin({ env: {}, root: tempRoot(false) });
        expect(() => hook(plugin, 'config')({}, { command: 'build', mode: 'production' })).toThrow(/pnpm run build:wasm:openrb338/);
    });

    it('lets the dev server run the stub, with a warning, when the module was never built', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const plugin = hyphonOpenrb338Plugin({ env: {}, root: tempRoot(false) });
            const config = hook(plugin, 'config')({}, { command: 'serve', mode: 'development' }) as { define: Record<string, string> };
            expect(config.define.__HYPHON_OPENRB338__).toBe('false');
            expect(warn.mock.calls.flat().join(' ')).toMatch(/pnpm run build:wasm:openrb338/);
            const id = hook(plugin, 'resolveId')(OPENRB338_VIRTUAL_ID) as string;
            expect(hook(plugin, 'load')(id)).toBe('export default null;\n');
        } finally {
            warn.mockRestore();
        }
    });

    it('never needs the module under Vitest (no define, no throw)', () => {
        const plugin = hyphonOpenrb338Plugin({ env: { VITEST: 'true' }, root: tempRoot(false) });
        expect(hook(plugin, 'config')({}, { command: 'serve', mode: 'test' })).toBeUndefined();
    });

    it('a dev module URL enables the flag without bundling anything', () => {
        const plugin = hyphonOpenrb338Plugin({ env: { ...STUB, VITE_OPENRB338_WASM_URL: '/@fs/x/openrb338.wasm' }, root: tempRoot(false) });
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

    it('builds the module before every bundle the scripts make, and nothing opts out', () => {
        const scripts = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
        expect(Object.entries(scripts).filter(([, cmd]) => /HYPHON_OPENRB338=/.test(cmd)).map(([name]) => name)).toEqual([]);
        for (const changed of [false, true]) {
            const steps = releaseSteps({ changed }).map((step) => step.join(' '));
            const built = steps.findIndex((c) => c.includes('build:wasm:openrb338'));
            expect(built, String(changed)).toBeGreaterThanOrEqual(0);
            expect(built, String(changed)).toBeLessThan(steps.findIndex((c) => c.includes('build:web')));
        }
        const dev = scripts.dev;
        expect(dev.indexOf('build:wasm:openrb338'), 'dev').toBeGreaterThanOrEqual(0);
        expect(dev.indexOf('build:wasm:openrb338'), 'dev').toBeLessThan(Math.max(dev.indexOf('build:web'), dev.indexOf('vite')));
    });
});
