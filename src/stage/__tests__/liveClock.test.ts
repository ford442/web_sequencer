import { describe, expect, it } from 'vitest';
import { createTempoMap } from '@/arrangement/tempoMap';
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
  const timeline = { totalSteps: 32, stepSeconds: T, map: createTempoMap({ tempo: 120 }) };
  it('loops a pattern', () => {
    expect(stageTime(run(40, 1), 1, T, 0, timeline)).toBeCloseTo(8 * T);
    // The last of the loop is still heard while the first step is already scheduled.
    expect(stageTime(run(32, 1), 1 - T / 2, T, 0, timeline)).toBeCloseTo(31.5 * T);
  });

  it('finds the moment of a song whose tempo changes (#1828)', () => {
    // 120 BPM for four beats, then 60: a step is 0.125 s and then 0.25 s.
    const changing = { ...timeline, map: createTempoMap({ tempo: 120, tempoMap: { tempo: [{ id: 'a', beat: 4, bpm: 60, curve: 'step' }], meter: [] } }) };
    expect(stageTime(run(20, 1, 20), 1 + T, 2 * T, 0, changing)).toBeCloseTo(16 * T + 4.5 * 2 * T);
  });

  it('follows the song position, wherever the run started', () => {
    expect(stageTime(run(5, 1, 100), 1 + T / 2, T, 0, timeline)).toBeCloseTo(100.5 * T);
    expect(stageTime(run(0, 1, 0), 0.9, T, 0, timeline)).toBe(0);
  });
});
