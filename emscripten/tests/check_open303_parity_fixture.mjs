#!/usr/bin/env node
/**
 * Compare a fresh render of an open303 C++ reference with its committed
 * fixture: tb303_ts_parity_dump (fixtures/open303CppParity.json) or
 * tb303_live_event_dump (fixtures/open303LiveEventParity.json), both under
 * src/audio/offline/__tests__/.
 *
 * Both sides are the C++ voice, so they agree to libm noise: event scripts,
 * patterns and frame counts must be identical, dB figures within 0.02 dB
 * (silence exactly where the fixture has it), per-step pitch within 0.1 %, and
 * the non-zero runs within 2 frames. A larger
 * difference means open303_wrapper.cpp (or the voice core) changed: regenerate
 * the fixture (usage in its dump's header) and the TS tests re-measure
 * OfflineOpen303Engine.ts against it.
 *
 * Usage: node emscripten/tests/check_open303_parity_fixture.mjs <fresh.json> <committed.json>
 */
import { readFileSync } from 'node:fs';

const DB_TOLERANCE = 0.02;
const SPAN_TOLERANCE_FRAMES = 2;
const PITCH_TOLERANCE = 0.001;
const EXACT_KEYS = ['model', 'oversample', 'sampleRate', 'stepFrames', 'preRollFrames', 'stepSeconds', 'totalFrames', 'events', 'knobs', 'lanes', 'steps'];
const DB_KEYS = ['stepRmsDb', 'blockRmsDb', 'blockDiffRmsDb', 'stepDiffRmsDb'];

const [freshPath, committedPath] = process.argv.slice(2);
if (!freshPath || !committedPath) {
  console.error('usage: check_open303_parity_fixture.mjs <fresh.json> <committed.json>');
  process.exit(2);
}
const fresh = JSON.parse(readFileSync(freshPath, 'utf8'));
const committed = JSON.parse(readFileSync(committedPath, 'utf8'));

const problems = [];
const same = (label, a, b) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`${label}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
};

same('statFrames', fresh.statFrames, committed.statFrames);
same('pitch', fresh.pitch, committed.pitch);
same('case count', fresh.cases.length, committed.cases.length);
fresh.cases.forEach((f, i) => {
  const c = committed.cases[i];
  if (!c) return;
  const id = `${f.model} ${f.oversample ?? 1}x @${f.sampleRate}`;
  for (const key of EXACT_KEYS) {
    same(`${id} ${key}`, f[key], c[key]);
  }
  for (const key of DB_KEYS) {
    if (f[key] === undefined && c[key] === undefined) continue;
    if (!f[key] || !c[key]) {
      problems.push(`${id} ${key}: present on one side only`);
      continue;
    }
    if (f[key].length !== c[key].length) {
      problems.push(`${id} ${key}: length ${f[key].length} != ${c[key].length}`);
      continue;
    }
    f[key].forEach((v, j) => {
      const w = c[key][j];
      if ((v === null) !== (w === null) || (v !== null && Math.abs(v - w) > DB_TOLERANCE)) {
        problems.push(`${id} ${key}[${j}]: ${v} != ${w}`);
      }
    });
  }
  if (f.stepPitchHz || c.stepPitchHz) {
    const a = f.stepPitchHz ?? [];
    const b = c.stepPitchHz ?? [];
    if (a.length !== b.length) problems.push(`${id} stepPitchHz: length ${a.length} != ${b.length}`);
    else a.forEach((v, j) => {
      if (Math.abs(v - b[j]) > PITCH_TOLERANCE * Math.max(1, b[j])) problems.push(`${id} stepPitchHz[${j}]: ${v} != ${b[j]}`);
    });
  }
  if (f.nonzeroSpans.length !== c.nonzeroSpans.length) {
    problems.push(`${id} nonzeroSpans: ${JSON.stringify(f.nonzeroSpans)} != ${JSON.stringify(c.nonzeroSpans)}`);
  } else {
    f.nonzeroSpans.forEach(([a, b], j) => {
      const [ca, cb] = c.nonzeroSpans[j];
      if (Math.abs(a - ca) > SPAN_TOLERANCE_FRAMES || Math.abs(b - cb) > SPAN_TOLERANCE_FRAMES) {
        problems.push(`${id} nonzeroSpans[${j}]: [${a}, ${b}] != [${ca}, ${cb}]`);
      }
    });
  }
});

if (problems.length) {
  console.error(`FAIL: the open303 C++ voice no longer matches ${committedPath}:`);
  for (const p of problems.slice(0, 20)) console.error(`  ${p}`);
  if (problems.length > 20) console.error(`  … and ${problems.length - 20} more`);
  console.error('Regenerate it (usage in the header of its dump in emscripten/tests/) and re-run the TS parity tests.');
  process.exit(1);
}
console.log(`PASS: open303 C++ voice matches ${committedPath} (${fresh.cases.length} cases)`);
