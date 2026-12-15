/**
 * The offline Open303 port's VCA: the envelope gates the output, as the live
 * voice's does (open303_wrapper.cpp, `gain = volume * envLevel`, #1578). Before
 * this, the port played `gain = volume`: a held note never decayed, the voice
 * droned before its first note-on, and every offline render (stem / WAV
 * export, XM one-shot, the 303 comparison harness) of an open303-family voice
 * or of jc303 (rendered with stock coefficients) sustained between hits.
 *
 * The parity half replays the event script in fixtures/open303CppParity.json,
 * written by emscripten/tests/tb303_ts_parity_dump.cpp from the C++ voice, and
 * compares measurements rather than samples: the C++ voice runs in float32 and
 * the port in float64, so their oscillator phases drift apart within a few
 * steps (saw edges a sample apart) while levels, brightness and silence agree.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OFFLINE_303_MODELS,
  OfflineOpen303Engine,
  renderOffline303Pattern,
  type Offline303Params,
  type OversampleFactor,
} from '../OfflineOpen303Engine';

const SR = 44100;
const STEP_FRAMES = Math.round(0.125 * SR); // 16ths at 120 BPM
const PARAMS: Partial<Offline303Params> = {
  waveform: 0,
  cutoff: 0.35,
  resonance: 0.7,
  envMod: 0.55,
  decay: 0.5,
  accent: 0.7,
  volume: 0.8,
};

// ── Tolerances for TS vs C++ (each about twice the worst case measured on the
// four fixture cases when the fix landed: 0.135 dB, 0.257 dB, 0.747 dB, 3 frames).
/** RMS per step, for steps above -100 dBFS. */
const STEP_RMS_TOLERANCE_DB = 0.25;
/** RMS per 512-frame block, for blocks above -100 dBFS. */
const BLOCK_RMS_TOLERANCE_DB = 0.5;
/**
 * RMS of the first difference per block (brightness: the filter envelope),
 * above -100 dBFS. Blocks holding a note-on are left out: how the first edge
 * of the new note lands depends on the oscillator phase, the one thing that drifts.
 */
const BLOCK_BRIGHTNESS_TOLERANCE_DB = 1.5;
/** Edges of each run of non-zero samples (the 1e-6 envelope floor is crossed a few frames apart). */
const SPAN_TOLERANCE_FRAMES = 8;
const MEASURE_FLOOR_DB = -100;

function render(engine: OfflineOpen303Engine, frames: number): Float32Array {
  const out = new Float32Array(frames);
  const block = new Float32Array(128);
  for (let w = 0; w < frames; ) {
    const n = Math.min(128, frames - w);
    engine.process(block, n);
    out.set(block.subarray(0, n), w);
    w += n;
  }
  return out;
}

function rms(buf: Float32Array, start = 0, end = buf.length): number {
  let sum = 0;
  for (let i = start; i < end; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / Math.max(1, end - start));
}

const toDb = (x: number): number | null => (x > 0 ? 20 * Math.log10(x) : null);

/** Index of the first sample that is not +0 (bit-exact: -0 counts as not zero). */
function firstNotPositiveZero(buf: Float32Array, start = 0): number {
  for (let i = start; i < buf.length; i++) if (!Object.is(buf[i], 0)) return i;
  return -1;
}

const FAMILY_IDS = [...OFFLINE_303_MODELS.map((m) => m.id), 'jc303'];

describe('OfflineOpen303Engine VCA (matches open303_wrapper.cpp)', () => {
  it.each([1, 2, 4] as OversampleFactor[])('is bit-exact zero before the first note-on (%ix)', (os) => {
    const engine = new OfflineOpen303Engine(SR, 'stock-open303', PARAMS);
    engine.setOversample(os);
    expect(firstNotPositiveZero(render(engine, 4096))).toBe(-1);
  });

  it.each(FAMILY_IDS)('%s: a held note at decay 0 falls by more than 40 dB within 2 steps', (id) => {
    // The C++ voice's figure (fixture, stock): the note-on step at -24.7 dBFS, two steps on at -67.1 dBFS.
    const engine = new OfflineOpen303Engine(SR, id, { ...PARAMS, decay: 0 });
    engine.noteOn(36, 90); // held: no note-off for the whole render
    const out = render(engine, STEP_FRAMES * 8);
    const onStep = rms(out, 0, STEP_FRAMES);
    const twoLater = rms(out, 2 * STEP_FRAMES, 3 * STEP_FRAMES);
    expect(onStep).toBeGreaterThan(0.01);
    expect(20 * Math.log10(onStep / Math.max(twoLater, 1e-12))).toBeGreaterThan(40);
  });

  it.each([1, 2, 4] as OversampleFactor[])(
    'returns to bit-exact zero once the envelope passes its 1e-6 floor, and a new note sounds again (%ix)',
    (os) => {
      const engine = new OfflineOpen303Engine(SR, 'stock-open303', { ...PARAMS, decay: 0 });
      engine.setOversample(os);
      engine.noteOn(36, 90);
      // 1e-6 is 13.8 time constants; at decay 0 the stock constant is 50 ms → 0.69 s.
      const out = render(engine, SR);
      let lastSound = out.length - 1;
      while (lastSound >= 0 && out[lastSound] === 0) lastSound--;
      expect(lastSound).toBeGreaterThan(0.5 * SR);
      expect(lastSound).toBeLessThan(0.8 * SR);
      expect(firstNotPositiveZero(out, lastSound + 1)).toBe(-1);
      expect(firstNotPositiveZero(render(engine, SR))).toBe(-1); // and stays there
      engine.noteOn(43, 90);
      expect(rms(render(engine, STEP_FRAMES))).toBeGreaterThan(0.01);
    },
  );

  it('a note-off leaves the envelope decaying (303: no release stage), allNotesOff silences at once', () => {
    const held = new OfflineOpen303Engine(SR, 'stock-open303', PARAMS);
    const released = new OfflineOpen303Engine(SR, 'stock-open303', PARAMS);
    held.noteOn(36, 90);
    released.noteOn(36, 90);
    render(held, STEP_FRAMES);
    render(released, STEP_FRAMES);
    released.noteOff(36);
    expect(render(released, STEP_FRAMES)).toEqual(render(held, STEP_FRAMES));

    held.allNotesOff();
    expect(firstNotPositiveZero(render(held, STEP_FRAMES))).toBe(-1);
  });

  it('renderOffline303Pattern: a long step decays to silence instead of sustaining', () => {
    const out = renderOffline303Pattern('stock-open303', {
      steps: [{ note: 36 }],
      stepDurationSec: 1.5,
      params: { ...PARAMS, decay: 0 },
    });
    expect(rms(out, 0, STEP_FRAMES)).toBeGreaterThan(0.01);
    expect(firstNotPositiveZero(out, SR)).toBe(-1);
  });
});

// ── TS vs C++ ────────────────────────────────────────────────────────────────

type FixtureEvent = ['on', number, number, number] | ['off', number, number] | ['param', number, number, number];

interface FixtureCase {
  model: string;
  oversample: OversampleFactor;
  sampleRate: number;
  stepFrames: number;
  preRollFrames: number;
  totalFrames: number;
  events: FixtureEvent[];
  stepRmsDb: (number | null)[];
  blockRmsDb: (number | null)[];
  blockDiffRmsDb: (number | null)[];
  nonzeroSpans: [number, number][];
}

const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/open303CppParity.json'), 'utf8'),
) as { statFrames: number; cases: FixtureCase[] };

/** Open303Param ids (open303_wrapper.cpp) the script uses → the port's param keys. */
const PARAM_KEYS: Readonly<Record<number, keyof Offline303Params>> = {
  0: 'waveform',
  2: 'cutoff',
  3: 'resonance',
  4: 'envMod',
  5: 'decay',
  6: 'accent',
  7: 'volume',
  10: 'accentDecay',
  11: 'slideTime',
  13: 'squareDrv',
};

function renderFixtureCase(c: FixtureCase): Float32Array {
  const engine = new OfflineOpen303Engine(c.sampleRate, c.model);
  engine.setOversample(c.oversample);
  const out = new Float32Array(c.totalFrames);
  const block = new Float32Array(128);
  let written = 0;
  const renderTo = (frame: number) => {
    while (written < frame) {
      const n = Math.min(block.length, frame - written);
      engine.process(block, n);
      out.set(block.subarray(0, n), written);
      written += n;
    }
  };
  for (const event of c.events) {
    renderTo(event[1]);
    if (event[0] === 'on') engine.noteOn(event[2], event[3]);
    else if (event[0] === 'off') engine.noteOff(event[2]);
    else {
      const key = PARAM_KEYS[event[2]];
      if (!key) throw new Error(`fixture uses Open303Param ${event[2]}, which the port does not read`);
      engine.setParams({ [key]: event[3] });
    }
  }
  renderTo(c.totalFrames);
  return out;
}

function measure(out: Float32Array, c: FixtureCase, statFrames: number) {
  const blockRmsDb: (number | null)[] = [];
  const blockDiffRmsDb: (number | null)[] = [];
  for (let a = 0; a < out.length; a += statFrames) {
    const z = Math.min(out.length, a + statFrames);
    let d = 0;
    for (let i = a; i < z; i++) {
      const di = out[i] - (i > 0 ? out[i - 1] : 0);
      d += di * di;
    }
    blockRmsDb.push(toDb(rms(out, a, z)));
    blockDiffRmsDb.push(toDb(Math.sqrt(d / (z - a))));
  }
  const stepRmsDb: (number | null)[] = [toDb(rms(out, 0, c.preRollFrames))];
  for (let s = 0; s * c.stepFrames + c.preRollFrames < c.totalFrames; s++) {
    const a = c.preRollFrames + s * c.stepFrames;
    stepRmsDb.push(toDb(rms(out, a, a + c.stepFrames)));
  }
  const nonzeroSpans: [number, number][] = [];
  for (let i = 0; i < out.length; i++) {
    if (out[i] === 0) continue;
    const last = nonzeroSpans[nonzeroSpans.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else nonzeroSpans.push([i, i + 1]);
  }
  return { blockRmsDb, blockDiffRmsDb, stepRmsDb, nonzeroSpans };
}

/** Indices where the two disagree beyond `tolerance` (silence must match exactly). */
function mismatches(
  ts: (number | null)[],
  cpp: (number | null)[],
  tolerance: number,
  skip: ReadonlySet<number> = new Set(),
): string[] {
  expect(ts.length).toBe(cpp.length);
  const out: string[] = [];
  ts.forEach((v, i) => {
    const w = cpp[i];
    if ((v === null) !== (w === null)) out.push(`[${i}] ts ${v} vs C++ ${w} (silence differs)`);
    else if (v !== null && w !== null && w >= MEASURE_FLOOR_DB && !skip.has(i) && Math.abs(v - w) > tolerance) {
      out.push(`[${i}] ts ${v.toFixed(3)} vs C++ ${w.toFixed(3)} dB`);
    }
  });
  return out;
}

describe('OfflineOpen303Engine vs the C++ open303 voice (fixtures/open303CppParity.json)', () => {
  it('the fixture covers the cases this test is about', () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(4);
    const stock = fixture.cases.find((c) => c.model === 'stock-open303' && c.oversample === 1)!;
    // The C++ voice: silent pre-roll, and the held decay-0 note (note-on at step 5) down > 40 dB by step 7.
    expect(stock.stepRmsDb[0]).toBeNull();
    expect(stock.stepRmsDb[1 + 5]! - stock.stepRmsDb[1 + 7]!).toBeGreaterThan(40);
    // A rest, slides, accents, oversampling and a second sample rate.
    expect(stock.events.some((e) => e[0] === 'off' && !stock.events.some((o) => o[0] === 'on' && o[1] === e[1]))).toBe(true);
    expect(new Set(fixture.cases.map((c) => c.oversample))).toEqual(new Set([1, 2, 4]));
    expect(new Set(fixture.cases.map((c) => c.sampleRate)).size).toBeGreaterThan(1);
  });

  describe.each(fixture.cases.map((c) => [`${c.model} ${c.oversample}x @ ${c.sampleRate} Hz`, c] as const))(
    '%s',
    (_label, c) => {
      const ts = measure(renderFixtureCase(c), c, fixture.statFrames);
      const noteOnBlocks = new Set(c.events.filter((e) => e[0] === 'on').map((e) => Math.floor(e[1] / fixture.statFrames)));

      it(`RMS per step within ${STEP_RMS_TOLERANCE_DB} dB`, () => {
        expect(mismatches(ts.stepRmsDb, c.stepRmsDb, STEP_RMS_TOLERANCE_DB)).toEqual([]);
      });

      it(`RMS per ${fixture.statFrames}-frame block within ${BLOCK_RMS_TOLERANCE_DB} dB`, () => {
        expect(mismatches(ts.blockRmsDb, c.blockRmsDb, BLOCK_RMS_TOLERANCE_DB)).toEqual([]);
      });

      it(`brightness per block within ${BLOCK_BRIGHTNESS_TOLERANCE_DB} dB (note-on blocks excepted)`, () => {
        expect(mismatches(ts.blockDiffRmsDb, c.blockDiffRmsDb, BLOCK_BRIGHTNESS_TOLERANCE_DB, noteOnBlocks)).toEqual([]);
      });

      it(`silent exactly where the C++ voice is (run edges within ${SPAN_TOLERANCE_FRAMES} frames)`, () => {
        expect(ts.nonzeroSpans.length).toBe(c.nonzeroSpans.length);
        ts.nonzeroSpans.forEach(([a, b], i) => {
          expect(Math.abs(a - c.nonzeroSpans[i][0])).toBeLessThanOrEqual(SPAN_TOLERANCE_FRAMES);
          expect(Math.abs(b - c.nonzeroSpans[i][1])).toBeLessThanOrEqual(SPAN_TOLERANCE_FRAMES);
        });
      });
    },
  );
});
