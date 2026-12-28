#!/usr/bin/env node
/**
 * The gate of the `E2E summary` job (.github/workflows/playwright-e2e.yml):
 *
 *   BUILD_RESULT=success TEST_RESULT=success node scripts/check-e2e-results.mjs e2e-results.json
 *
 * Fails unless the build and every shard succeeded, nothing in the merged JSON report failed,
 * and every test that `playwright test --list` knows about is in that report. The last one is
 * what a hand-written shard matrix can get wrong without any job going red: a missing shard
 * or filter leaves tests that no job runs.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Every test of a JSON report as `[project] file › describe › title`, with its outcome. */
export function testsOf(report) {
  const out = new Map();
  const walk = (suite, titles) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        out.set(`[${test.projectName}] ${[spec.file, ...titles, spec.title].join(' › ')}`, {
          project: test.projectName,
          status: test.status,
          ms: (test.results ?? []).reduce((sum, result) => sum + result.duration, 0),
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child, [...titles, child.title]);
  };
  // The top suite of a report is the file itself: its title is already `spec.file`.
  for (const file of report.suites ?? []) walk(file, []);
  return out;
}

/** What is wrong with a run, as lines of text. Empty when it passed. */
export function problems({ results, listed, ran }) {
  const out = [];
  for (const [job, result] of Object.entries(results)) {
    if (result !== 'success') out.push(`the ${job} job(s) ended in "${result ?? 'no result'}"`);
  }
  if (!ran) return [...out, 'there is no merged report'];
  const missing = [...listed.keys()].filter((id) => !ran.has(id));
  if (missing.length > 0) {
    out.push(`${missing.length} of ${listed.size} listed tests are in no shard's report:`, ...missing.slice(0, 20).map((id) => `  ${id}`));
  }
  const failed = [...ran].filter(([, test]) => test.status === 'unexpected');
  if (failed.length > 0) out.push(`${failed.length} test(s) failed:`, ...failed.slice(0, 20).map(([id]) => `  ${id}`));
  return out;
}

/** Counts per browser, as a Markdown table. */
export function table(ran) {
  const rows = new Map();
  for (const { project, status, ms } of ran.values()) {
    const row = rows.get(project) ?? { tests: 0, expected: 0, unexpected: 0, flaky: 0, skipped: 0, ms: 0 };
    row.tests++;
    row[status]++;
    row.ms += ms;
    rows.set(project, row);
  }
  return [
    '| Browser | Tests | Passed | Failed | Flaky | Skipped | Test time |',
    '|---|---|---|---|---|---|---|',
    ...[...rows].map(([project, r]) => `| ${project} | ${r.tests} | ${r.expected} | ${r.unexpected} | ${r.flaky} | ${r.skipped} | ${(r.ms / 60_000).toFixed(1)} min |`),
    '',
  ].join('\n');
}

function listTests() {
  const run = spawnSync('pnpm', ['exec', 'playwright', 'test', '--list', '--reporter=json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === 'win32',
    // The environment of this step names the merged report's file; the list goes to stdout.
    env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: '' },
  });
  if (run.status !== 0) throw new Error(`playwright test --list failed:\n${run.stderr || run.stdout}`);
  return testsOf(JSON.parse(run.stdout));
}

function main([reportPath]) {
  const ran = reportPath && existsSync(reportPath) ? testsOf(JSON.parse(readFileSync(reportPath, 'utf8'))) : null;
  const listed = listTests();
  if (ran) {
    const summary = table(ran);
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  const found = problems({ results: { build: process.env.BUILD_RESULT, test: process.env.TEST_RESULT }, listed, ran });
  if (found.length > 0) {
    console.error(found.join('\n'));
    return 1;
  }
  console.log(`[check-e2e-results] all ${listed.size} listed tests reported, none failed`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main(process.argv.slice(2));
}
