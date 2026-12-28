/**
 * The two scripts behind the `E2E summary` job. It is the check that decides whether a
 * pull request may merge, so the ways it must go red are pinned here.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { problems, table, testsOf } from '../../scripts/check-e2e-results.mjs';
import { mergeVisualReports } from '../../scripts/merge-visual-reports.mjs';

/** The shape of Playwright's JSON report: one suite per file, describes nested in it. */
const report = (...tests: [project: string, describe: string, title: string, status: string][]) => ({
    suites: tests.map(([projectName, describeTitle, title, status]) => ({
        title: 'a.spec.ts',
        specs: [],
        suites: [{ title: describeTitle, specs: [{ file: 'a.spec.ts', title, tests: [{ projectName, status, results: [{ duration: 60_000 }] }] }] }],
    })),
});

const listed = testsOf(report(['chromium', 'd', 'one', 'skipped'], ['webkit', 'd', 'one', 'skipped']));
const ok = { build: 'success', test: 'success' };

describe('check-e2e-results', () => {
    it('passes when every listed test reported and none failed', () => {
        const ran = testsOf(report(['chromium', 'd', 'one', 'expected'], ['webkit', 'd', 'one', 'flaky']));
        expect(problems({ results: ok, listed, ran })).toEqual([]);
        expect(table(ran)).toContain('| chromium | 1 | 1 | 0 | 0 | 0 | 1.0 min |');
    });

    it.each(['failure', 'cancelled', 'skipped', undefined])('fails when the shards ended in %s', (test) => {
        expect(problems({ results: { build: 'success', test }, listed, ran: listed })).not.toEqual([]);
    });

    it('fails when a listed test is in no report, although every job passed', () => {
        const ran = testsOf(report(['chromium', 'd', 'one', 'expected']));
        expect(problems({ results: ok, listed, ran }).join('\n')).toContain('[webkit] a.spec.ts › d › one');
    });

    it('fails on a failed test, and without a merged report', () => {
        const ran = testsOf(report(['chromium', 'd', 'one', 'unexpected'], ['webkit', 'd', 'one', 'expected']));
        expect(problems({ results: ok, listed, ran }).join('\n')).toContain('1 test(s) failed');
        expect(problems({ results: ok, listed, ran: null })).toEqual(['there is no merged report']);
    });
});

describe('merge-visual-reports', () => {
    let dir = '';
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('joins the state lists of two shards of one browser and keeps every screenshot', () => {
        dir = mkdtempSync(join(tmpdir(), 'visual-shards-'));
        for (const [shard, state] of [['chromium-1', 'boot'], ['chromium-2', 'main']]) {
            const from = join(dir, 'in', `visual-report-${shard}`);
            mkdirSync(join(from, 'chromium'), { recursive: true });
            writeFileSync(join(from, 'states-chromium.json'), JSON.stringify([{ state }]));
            writeFileSync(join(from, 'chromium', `${state}-390x844.png`), state);
        }
        const out = join(dir, 'out');
        expect(mergeVisualReports(join(dir, 'in'), out)).toEqual({ images: 2, states: 1 });
        expect(JSON.parse(readFileSync(join(out, 'states-chromium.json'), 'utf8'))).toEqual([{ state: 'boot' }, { state: 'main' }]);
        expect(readFileSync(join(out, 'chromium', 'main-390x844.png'), 'utf8')).toBe('main');
    });
});
