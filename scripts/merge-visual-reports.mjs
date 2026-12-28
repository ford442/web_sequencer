#!/usr/bin/env node
/**
 * Joins the visual-report folders of the E2E shards into the one that a single run of
 * tests/visual-showcase.spec.ts would have written (scripts/visual-report.mjs reads it):
 *
 *   node scripts/merge-visual-reports.mjs <downloaded-shards> <out>
 *
 *   <out>/states-<browser>.json   the states of every shard of that browser, one after another
 *   <out>/<browser>/<name>.png    every screenshot
 *
 * The input is searched at any depth: download-artifact puts each shard in a folder of its
 * own, except when only one artifact matches.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

function* filesUnder(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* filesUnder(full);
    else yield full;
  }
}

export function mergeVisualReports(from, out) {
  const states = new Map();
  let images = 0;
  if (existsSync(from)) {
    // Sorted, so the joined list reads the same whatever order the shards arrived in.
    for (const file of [...filesUnder(from)].sort()) {
      const name = basename(file);
      if (/^states-.*\.json$/.test(name)) {
        states.set(name, [...(states.get(name) ?? []), ...JSON.parse(readFileSync(file, 'utf8'))]);
      } else if (name.endsWith('.png')) {
        const target = join(out, basename(dirname(file)));
        mkdirSync(target, { recursive: true });
        copyFileSync(file, join(target, name));
        images++;
      }
    }
  }
  for (const [name, rows] of states) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, name), JSON.stringify(rows, null, 2));
  }
  return { images, states: states.size };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [from, out] = process.argv.slice(2);
  if (!from || !out) {
    console.error('usage: merge-visual-reports.mjs <downloaded-shards> <out>');
    process.exit(2);
  }
  const { images, states } = mergeVisualReports(from, out);
  console.log(`[merge-visual-reports] ${images} screenshot(s), ${states} state list(s) -> ${out}`);
}
