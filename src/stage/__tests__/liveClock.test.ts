import { describe, expect, it } from 'vitest';
import { heardStep, stageTime } from '../liveClock';

const T = 0.125;
const run = (absStep: number, audioTime: number, songStep: number | null = null) => ({ absStep, audioTime, songStep });

describe('heardStep', () => {
  it('moves through the step that is sounding', () => {
    expect(heardStep(run(8, 1), 1, T, 0)).toBe(8);
    expect(heardStep(run(8, 1), 1 + T / 2, T, 0)).toBeCloseTo(8.5);
  });

  it('walks back over the output latency, along the swing', () => {
    expect(heardStep(run(8, 1), 1 - 2.5 * T, T, 0)).toBeCloseTo(5.5);
    // Step 7 is short and step 6 long: 6 starts two whole steps before 8.
    expect(heardStep(run(8, 1), 1 - 2 * T, T, 0.4)).toBeCloseTo(6);
    expect(heardStep(run(8, 1), 1 - T * 0.8, T, 0.4)).toBeCloseTo(7);
    expect(heardStep(run(1, 1), 0, T, 0)).toBe(0);
  });

  it('holds still when the next step is late', () => {
    expect(heardStep(run(8, 1), 1 + 10 * T, T, 0)).toBe(10);
  });
});

describe('stageTime', () => {
  const timeline = { totalSteps: 32, stepSeconds: T };
  it('loops a pattern', () => {
    expect(stageTime(run(40, 1), 1, T, 0, timeline)).toBeCloseTo(8 * T);
    // The last of the loop is still heard while the first step is already scheduled.
    expect(stageTime(run(32, 1), 1 - T / 2, T, 0, timeline)).toBeCloseTo(31.5 * T);
  });

  it('follows the song position, wherever the run started', () => {
    expect(stageTime(run(5, 1, 100), 1 + T / 2, T, 0, timeline)).toBeCloseTo(100.5 * T);
    expect(stageTime(run(0, 1, 0), 0.9, T, 0, timeline)).toBe(0);
  });
});
