/**
 * Rendered 303 = live 303 (#1773).
 *
 * fixtures/open303LiveEventParity.json is a bassline (rests, slides, a note
 * held into the next, accents, lane changes) played through the live open303
 * voice the way the worklet plays it: the event path, with the native
 * MonoNoteEngine in front of the engine, fed what playSynth and the automation
 * scheduler send (emscripten/tests/tb303_live_event_dump.cpp). This test
 * renders the same pattern the way the stem / WAV export's 303 route does
 * (stemExport303.ts → renderOffline303Pattern) and requires the two to match
 * within the C++ / TS parity tolerances: per-step level, brightness and pitch,
 * and the exact silent runs.
 *
 * Samples are not compared: the voice runs in float32 and the port in float64,
 * so saw edges drift a sample apart within a few steps (see
 * OfflineOpen303Engine.vca.test.ts). The control at the end shows the pitch
 * check catches a renderer that glides on slide steps, as the offline path
 * did before this fix while the live voice never has.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OfflineOpen303Engine,
  renderOffline303Pattern,
  stepStartFrame,
  type Offline303Params,
  type Offline303PatternData,
  type Offline303Step,
} from '../OfflineOpen303Engine';
import { knobFieldsFor, knobsOnNoteSteps } from '../../../utils/stemExport303';

interface FixtureStep { rest?: boolean; note?: number; velocity?: number; slide?: boolean; length?: number }
interface FixtureCase {
  model: string;
  sampleRate: number;
  stepSeconds: number;
  totalFrames: number;
  knobs: Partial<Offline303Params>;
  lanes: Array<{ step: number; field: keyof Offline303Params; value: number }>;
  steps: FixtureStep[];
  stepRmsDb: Array<number | null>;
  stepDiffRmsDb: Array<number | null>;
  stepPitchHz: number[];
  nonzeroSpans: Array<[number, number]>;
}
interface Fixture {
  pitch: { offset: number; window: number; minHz: number; maxHz: number; lowpassHz: number };
  cases: FixtureCase[];
}

const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/open303LiveEventParity.json'), 'utf8'),
) as Fixture;

// Tolerances: a few times the worst case measured over the three cases when
// the fixture was written (0.021 dB level, 0.082 dB brightness, 0.26 % pitch,
// 1 frame). A semitone is 5.9 %; a glide into a slide step is off by more.
const STEP_RMS_TOLERANCE_DB = 0.1;
const STEP_BRIGHTNESS_TOLERANCE_DB = 0.25;
const PITCH_TOLERANCE = 0.0075; // an eighth of a semitone
const SPAN_TOLERANCE_FRAMES = 4;
const MEASURE_FLOOR_DB = -100;
/** Pitch is compared where a note sounds clearly; a decayed tail has no stable period. */
const PITCH_FLOOR_DB = -40;

const toDb = (x: number): number | null => (x > 0 ? 20 * Math.log10(x) : null);

/** The stem export's step plan for the fixture's steps (`planSteps`). */
function stemSteps(c: FixtureCase): Offline303Step[] {
  return c.steps.map((s) => {
    if (s.rest) return { note: 0, rest: true };
    const step: Offline303Step = { note: s.note!, velocity: s.velocity! };
    if (s.slide) step.slide = true;
    if (s.length !== undefined && s.length !== 1) step.gate = s.length;
    return step;
  });
}

/** A lane value from its step on, as the scheduler sends it on every step it covers. */
function laneSteps(c: FixtureCase): Array<Partial<Offline303Params> | undefined> {
  return c.steps.map((_, i) => {
    let out: Partial<Offline303Params> | undefined;
    for (const lane of c.lanes) if (lane.step <= i) (out ??= {})[lane.field] = lane.value;
    return out;
  });
}

function stemPattern(c: FixtureCase): Offline303PatternData {
  const steps = stemSteps(c);
  return {
    steps,
    stepDurationSec: c.stepSeconds,
    exactStepTiming: true,
    params: c.knobs,
    paramSteps: knobsOnNoteSteps(steps, laneSteps(c), c.knobs, knobFieldsFor('partB')),
  };
}

/** `pitchLowpass` in tb303_live_event_dump.cpp. */
function pitchLowpass(x: Float32Array, sampleRate: number): Float32Array {
  const a = 1 - Math.exp((-2 * Math.PI * fixture.pitch.lowpassHz) / sampleRate);
  const y = [0, 0, 0, 0];
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    let v = x[i];
    for (let k = 0; k < 4; k++) {
      y[k] += a * (v - y[k]);
      v = y[k];
    }
    out[i] = v;
  }
  return out;
}

/** `pitchAt` in tb303_live_event_dump.cpp, on the low-passed signal. */
function pitchAt(x: Float32Array, start: number, sampleRate: number): number {
  const { window, minHz, maxHz } = fixture.pitch;
  const minLag = Math.round(sampleRate / maxHz);
  const maxLag = Math.round(sampleRate / minHz);
  if (start + window + maxLag > x.length) return 0;
  let e0 = 0;
  for (let i = 0; i < window; i++) e0 += x[start + i] * x[start + i];
  if (e0 < 1e-12) return 0;
  const r = new Float64Array(maxLag + 1);
  let best = -1;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let c = 0;
    let el = 0;
    for (let i = 0; i < window; i++) {
      const a = x[start + i];
      const b = x[start + i + lag];
      c += a * b;
      el += b * b;
    }
    r[lag] = el > 0 ? c / Math.sqrt(e0 * el) : 0;
    if (r[lag] > best) best = r[lag];
  }
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (r[lag] >= 0.95 * best && r[lag] >= r[lag - 1] && r[lag] >= r[lag + 1]) return sampleRate / lag;
  }
  return 0;
}

interface Measured {
  stepRmsDb: Array<number | null>;
  stepDiffRmsDb: Array<number | null>;
  stepPitchHz: number[];
  nonzeroSpans: Array<[number, number]>;
}

function measure(out: Float32Array, c: FixtureCase): Measured {
  const frameOf = (step: number) => stepStartFrame(step, c.stepSeconds, c.sampleRate, true);
  const m: Measured = { stepRmsDb: [], stepDiffRmsDb: [], stepPitchHz: [], nonzeroSpans: [] };
  const low = pitchLowpass(out, c.sampleRate);
  for (let i = 0; i < c.steps.length; i++) {
    const a = frameOf(i);
    const z = frameOf(i + 1);
    let s = 0;
    let d = 0;
    for (let k = a; k < z; k++) {
      s += out[k] * out[k];
      const dk = out[k] - (k > 0 ? out[k - 1] : 0);
      d += dk * dk;
    }
    m.stepRmsDb.push(toDb(Math.sqrt(s / (z - a))));
    m.stepDiffRmsDb.push(toDb(Math.sqrt(d / (z - a))));
    m.stepPitchHz.push(pitchAt(low, a + fixture.pitch.offset, c.sampleRate));
  }
  for (let i = 0; i < out.length; i++) {
    if (out[i] === 0) continue;
    const last = m.nonzeroSpans[m.nonzeroSpans.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else m.nonzeroSpans.push([i, i + 1]);
  }
  return m;
}

/** Steps whose measured pitch differs from the live voice's by more than the tolerance. */
function pitchMismatches(c: FixtureCase, got: Measured): Array<{ step: number; live: number; render: number }> {
  const bad: Array<{ step: number; live: number; render: number }> = [];
  c.stepPitchHz.forEach((live, i) => {
    const level = c.stepRmsDb[i];
    if (c.steps[i].rest || level === null || level < PITCH_FLOOR_DB) return;
    if (Math.abs(got.stepPitchHz[i] - live) > PITCH_TOLERANCE * live) bad.push({ step: i, live, render: got.stepPitchHz[i] });
  });
  return bad;
}

describe('the stem export renders a 303 bassline as the live voice plays it', () => {
  it('the fixture is the pattern the export cares about', () => {
    for (const c of fixture.cases) {
      expect(c.steps.some((s) => s.rest)).toBe(true);
      expect(c.steps.some((s) => s.slide)).toBe(true);
      expect(c.steps.some((s) => (s.length ?? 1) > 1)).toBe(true);
      expect(c.lanes.length).toBeGreaterThan(0);
    }
  });

  for (const c of fixture.cases) {
    describe(`${c.model} @ ${c.sampleRate} Hz`, () => {
      const out = renderOffline303Pattern(c.model, stemPattern(c), { sampleRate: c.sampleRate });
      const got = measure(out, c);

      it('is the same length, silent exactly where live is', () => {
        expect(out.length).toBe(c.totalFrames);
        expect(got.nonzeroSpans.length).toBe(c.nonzeroSpans.length);
        got.nonzeroSpans.forEach(([a, b], i) => {
          expect(Math.abs(a - c.nonzeroSpans[i][0])).toBeLessThanOrEqual(SPAN_TOLERANCE_FRAMES);
          expect(Math.abs(b - c.nonzeroSpans[i][1])).toBeLessThanOrEqual(SPAN_TOLERANCE_FRAMES);
        });
      });

      it('has the live level and brightness on every step (rests are the decaying tail, not silence or a new note)', () => {
        c.stepRmsDb.forEach((live, i) => {
          if (live === null || live < MEASURE_FLOOR_DB) return;
          expect(got.stepRmsDb[i], `step ${i} level`).not.toBeNull();
          expect(Math.abs(got.stepRmsDb[i]! - live), `step ${i} level`).toBeLessThanOrEqual(STEP_RMS_TOLERANCE_DB);
        });
        c.stepDiffRmsDb.forEach((live, i) => {
          if (live === null || live < MEASURE_FLOOR_DB) return;
          expect(Math.abs(got.stepDiffRmsDb[i]! - live), `step ${i} brightness`).toBeLessThanOrEqual(STEP_BRIGHTNESS_TOLERANCE_DB);
        });
      });

      it('has the live pitch on every sounding step, slide steps included (live retriggers)', () => {
        expect(pitchMismatches(c, got)).toEqual([]);
      });
    });
  }

  it('control: a renderer that glides into slide steps fails the pitch check', () => {
    const c = fixture.cases[0];
    const pattern = stemPattern(c);
    // The pre-#1773 offline loop: no note-off before a slid-into note, so the
    // engine sees its gate open and glides; a rest was refused, here skipped.
    const engine = new OfflineOpen303Engine(c.sampleRate, c.model, c.knobs);
    const out = new Float32Array(c.totalFrames);
    const block = new Float32Array(128);
    let prev = -1;
    let write = 0;
    pattern.steps.forEach((step, i) => {
      const changes = pattern.paramSteps?.[i];
      if (changes) engine.setParams(changes);
      if (!step.rest) {
        if (!step.slide && prev >= 0) engine.noteOff(prev);
        engine.noteOn(step.note, step.velocity ?? 90);
        prev = step.note;
      }
      const end = stepStartFrame(i + 1, c.stepSeconds, c.sampleRate, true);
      while (write < end) {
        const n = Math.min(128, end - write);
        engine.process(block, n);
        out.set(block.subarray(0, n), write);
        write += n;
      }
    });
    const slid = c.steps.map((s, i) => (s.slide ? i : -1)).filter((i) => i >= 0);
    expect(pitchMismatches(c, measure(out, c)).map((m) => m.step)).toEqual(expect.arrayContaining(slid));
  });
});
