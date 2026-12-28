/**
 * Perf-tier: master loudness worklet audio-thread budget.
 * Documented in docs/PERFORMANCE_BUDGET.md.
 */

import { describe, expect, it } from 'vitest';
import { LoudnessMeter } from '../loudnessMeter';
import { TruePeakLimiter } from '../limiter';
import {
  assertPerfBudget,
  benchmarkMedian,
  recordPerfSample,
} from '@/test/helpers/perfBenchmark';

const SAMPLE_RATE = 48000;

const FRAMES = 128;
/** One second of input, so that skipping sees changing material. */
const QUANTA = 375;

/** Slice a stereo signal into render quanta. */
function quanta(left: (i: number) => number, right: (i: number) => number): Float32Array[][] {
  return Array.from({ length: QUANTA }, (_, q) =>
    [left, right].map((f) => Float32Array.from({ length: FRAMES }, (_unused, i) => f(q * FRAMES + i))),
  );
}

/** The live master worklet's stage: 4x limiter, then meter. */
function liveStage(input: Float32Array[][]): () => void {
  const limiter = new TruePeakLimiter(SAMPLE_RATE, 2, { detectOversample: 4 });
  const meter = new LoudnessMeter({ sampleRate: SAMPLE_RATE, channelCount: 2 });
  const output = [new Float32Array(FRAMES), new Float32Array(FRAMES)];
  let q = 0;
  return () => {
    limiter.process(input[q], output, FRAMES);
    meter.process(output, FRAMES);
    q = q + 1 === QUANTA ? 0 : q + 1;
  };
}

// Steady tones at -3 dBFS: the skip bound never falls below the limiter's
// target or the held peak, so every block runs the interpolation filter.
const WORST_CASE = quanta(
  (i) => 0.7 * Math.sin(i / 3),
  (i) => 0.7 * Math.sin(i / 3.1),
);

// A decaying kick over a quiet bass line, peaking near -2 dBFS: like most
// music, far below its own peak for most of the time.
const TYPICAL = quanta(
  (i) => 0.65 * Math.exp(-(i % 24000) / 3000) * Math.sin((i % 24000) / 130) + 0.12 * Math.sin(i / 60),
  (i) => 0.65 * Math.exp(-(i % 24000) / 3000) * Math.sin((i % 24000) / 130) + 0.12 * Math.sin(i / 45),
);

describe('audio-thread budget', () => {
  it.each([
    // The budget has to hold for the worst case; the typical case shows what
    // skipping the filter saves (docs/PERFORMANCE_BUDGET.md).
    { name: 'exportLoudness.quantum', input: WORST_CASE },
    { name: 'exportLoudness.quantum.typical', input: TYPICAL },
  ])('processes a stereo quantum within the documented budget: $name', ({ name, input }) => {
    const result = benchmarkMedian(liveStage(input), { warmup: 400, samples: 9, iterations: 2000 });

    recordPerfSample(name, result);

    // Functional ceiling from PERFORMANCE_BUDGET.md (0.5 ms); regression gate uses baseline JSON.
    assertPerfBudget(result, { name, absoluteCeilingMs: 0.5, regressionRatio: 1.25 });
  });

  it('costs clearly less on typical material than in the worst case', () => {
    const options = { warmup: 400, samples: 9, iterations: 1000 };
    const worst = benchmarkMedian(liveStage(WORST_CASE), options);
    const typical = benchmarkMedian(liveStage(TYPICAL), options);
    expect(typical.medianMs / worst.medianMs).toBeLessThan(0.7);
  });
});
