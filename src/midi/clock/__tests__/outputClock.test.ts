import { describe, expect, it } from 'vitest';
import { earliestStart, outputSettled, readOutputClock } from '../outputClock';

const context = (over: object) => ({ currentTime: 20, sampleRate: 48000, baseLatency: 0.01, outputLatency: 0.03, ...over }) as unknown as AudioContext;

describe('readOutputClock', () => {
  it('pairs the clocks where the sound comes out', () => {
    const clock = readOutputClock(context({ getOutputTimestamp: () => ({ contextTime: 19.95, performanceTime: 4990 }) }), 5000);
    expect(clock.heardAt(19.95)).toBeCloseTo(4990, 6);
    expect(clock.heardAt(20.95)).toBeCloseTo(5990, 6);
    expect(clock.audioTimeAt(5990)).toBeCloseTo(20.95, 9);
  });

  it.each([
    ['has no such method', {}],
    ['has not played anything yet', { getOutputTimestamp: () => ({ contextTime: 0, performanceTime: 0 }) }],
    ['was suspended since', { getOutputTimestamp: () => ({ contextTime: 19.95, performanceTime: 2000 }) }],
    ['reports nonsense', { getOutputTimestamp: () => ({ contextTime: 900, performanceTime: 4990 }) }],
  ])('goes by the reported latency when the context %s', (_what, over) => {
    expect(readOutputClock(context(over), 5000).heardAt(19.97)).toBeCloseTo(5000, 6);
    expect(readOutputClock(context({ ...over, outputLatency: undefined }), 5000).heardAt(19.99)).toBeCloseTo(5000, 6);
  });

  it('leaves the clock time to post its first step', () => {
    const ctx = context({});
    const at = earliestStart(ctx, readOutputClock(ctx, 5000));
    // 30 ms of latency, 55 ms of lookahead (latency + margin), 20 ms for the worklet.
    expect(at).toBeGreaterThan(5000 + 30 + 40);
    expect(at).toBeLessThan(5000 + 150);
  });
});

describe('outputSettled', () => {
  it('is no for a context that has only just started', () => {
    expect([0, 0.9, 1.5, 60].map((currentTime) => outputSettled(context({ currentTime })))).toEqual([false, false, true, true]);
  });
});
