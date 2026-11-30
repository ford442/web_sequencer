/**
 * check-release-dist's openrb-338 guard (#1727): the default dist must carry
 * neither openrb338.wasm (under any file name), its licence nor its notice;
 * the HYPHON_OPENRB338=1 flavour dist must carry all three.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, cleanupDistFixtures, makeDist, runCheck, wasmExporting } from '../test/helpers/releaseDistFixture';

afterEach(cleanupDistFixtures);

describe('check-release-dist openrb-338 guard (#1727)', () => {
    const FLAVOUR = { HYPHON_OPENRB338: '1' };
    const LICENSE = readFileSync(join(ROOT, 'openrb338', 'LICENSE'), 'utf8');
    const NOTICE = readFileSync(join(ROOT, 'openrb338', 'THIRD_PARTY_NOTICE.md'), 'utf8');
    const openrbWasm = wasmExporting(['openrb303_abi_version', 'openrb303_create']);

    /** A flavour dist: the module, its licence, and the notice appended. */
    function flavourDist(parts: { wasm?: boolean; license?: boolean; notice?: boolean } = {}): string {
        const dir = makeDist();
        if (parts.wasm !== false) writeFileSync(join(dir, 'assets', 'openrb338-Qw3rTy12.wasm'), openrbWasm);
        if (parts.license !== false) {
            mkdirSync(join(dir, 'licenses'), { recursive: true });
            writeFileSync(join(dir, 'licenses', 'openrb338-GPL-3.0.txt'), LICENSE);
        }
        if (parts.notice !== false) {
            writeFileSync(join(dir, 'THIRD_PARTY_NOTICES.md'), `${readFileSync(join(dir, 'THIRD_PARTY_NOTICES.md'), 'utf8')}\n---\n\n${NOTICE}`);
        }
        return dir;
    }

    it('passes the default dist, which carries none of it', () => {
        const result = runCheck(makeDist());
        expect(result.output).not.toContain('openrb-338');
        expect(result.status).toBe(0);
    });

    it('fails a default dist that carries the module, the licence or the notice', () => {
        for (const dir of [flavourDist({ license: false, notice: false }), flavourDist({ wasm: false, notice: false }), flavourDist({ wasm: false, license: false })]) {
            const result = runCheck(dir);
            expect(result.status).not.toBe(0);
            expect(result.output).toContain('openrb-338 default build');
        }
    });

    it('finds the module by its exports under any file name', () => {
        const dir = makeDist();
        writeFileSync(join(dir, 'assets', 'voice-Zx9.wasm'), openrbWasm);
        const result = runCheck(dir);
        expect(result.status).not.toBe(0);
        expect(result.output).toContain('assets/voice-Zx9.wasm');
    });

    it('passes a complete flavour dist in flavour mode', () => {
        const result = runCheck(flavourDist(), FLAVOUR);
        expect(result.output).not.toContain('openrb-338 flavour');
        expect(result.status).toBe(0);
    });

    it('fails a flavour dist without the module, licence or notice', () => {
        const cases: Array<[Parameters<typeof flavourDist>[0], string]> = [
            [{ wasm: false }, 'expected exactly one openrb338 wasm'],
            [{ license: false }, 'the GPL-3.0 text'],
            [{ notice: false }, 'lacks the openrb-338 section'],
        ];
        for (const [parts, message] of cases) {
            const result = runCheck(flavourDist(parts), FLAVOUR);
            expect(result.status).not.toBe(0);
            expect(result.output).toContain(message);
        }
    });
});
