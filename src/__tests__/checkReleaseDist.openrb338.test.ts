/**
 * check-release-dist's openrb-338 guard (#1727, #1730): the default dist —
 * openrb-338 is bundled, the project being GPL-3.0-or-later — must carry
 * openrb338.wasm, its licence and its notice; a HYPHON_OPENRB338=0 stub dist
 * must carry none of them (not the module under any file name either).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addOpenrb338ToDist, cleanupDistFixtures, makeDist, runCheck, wasmExporting } from '../test/helpers/releaseDistFixture';

afterEach(cleanupDistFixtures);

describe('check-release-dist openrb-338 guard (#1727)', () => {
    const STUB = { HYPHON_OPENRB338: '0' };
    const openrbWasm = wasmExporting(['openrb303_abi_version', 'openrb303_create']);

    /** A default dist with some of the module's parts left out. */
    function defaultDist(parts: { wasm?: boolean; license?: boolean; notice?: boolean } = {}): string {
        const dir = makeDist({ openrb338: false });
        addOpenrb338ToDist(dir, parts);
        return dir;
    }

    it('passes a complete default dist', () => {
        const result = runCheck(makeDist());
        expect(result.output).not.toContain('openrb-338');
        expect(result.status).toBe(0);
    });

    it('fails a default dist without the module, licence or notice', () => {
        const cases: Array<[Parameters<typeof defaultDist>[0], string]> = [
            [{ wasm: false }, 'expected exactly one openrb338 wasm'],
            [{ license: false }, 'the GPL-3.0 text'],
            [{ notice: false }, 'lacks the openrb-338 section'],
        ];
        for (const [parts, message] of cases) {
            const result = runCheck(defaultDist(parts));
            expect(result.status).not.toBe(0);
            expect(result.output).toContain('openrb-338 default build');
            expect(result.output).toContain(message);
        }
    });

    it('passes a stub dist (HYPHON_OPENRB338=0) that carries none of it', () => {
        const result = runCheck(makeDist({ openrb338: false }), STUB);
        expect(result.output).not.toContain('openrb-338');
        expect(result.status).toBe(0);
    });

    it('fails a stub dist that carries the module, the licence or the notice', () => {
        for (const parts of [
            { license: false, notice: false },
            { wasm: false, notice: false },
            { wasm: false, license: false },
        ]) {
            const result = runCheck(defaultDist(parts), STUB);
            expect(result.status).not.toBe(0);
            expect(result.output).toContain('openrb-338 stub build');
        }
    });

    it('finds the module by its exports under any file name', () => {
        const dir = makeDist({ openrb338: false });
        writeFileSync(join(dir, 'assets', 'voice-Zx9.wasm'), openrbWasm);
        const result = runCheck(dir, STUB);
        expect(result.status).not.toBe(0);
        expect(result.output).toContain('assets/voice-Zx9.wasm');
    });

    it('counts a second copy under another name in the default dist', () => {
        const dir = makeDist();
        writeFileSync(join(dir, 'assets', 'voice-Zx9.wasm'), openrbWasm);
        const result = runCheck(dir);
        expect(result.status).not.toBe(0);
        expect(result.output).toContain('found 2');
    });
});
