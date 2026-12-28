import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PlayedSong } from '@/midi/clock/songClock';
import { swingPercentToClock } from '@/utils/musicTheory';
import { MAX_START_AHEAD_MS, nextBar, parseRun, SongRun, stepOffsetMs, type RoomRun } from '../room/roomRun';

const RUN: RoomRun = { id: 'a', playing: true, tempo: 120, swing: 50, stepsPerBar: 16, anchorStep: 0, anchorAt: 10_000, by: 1 };
const run = (over: Partial<RoomRun> = {}): RoomRun => ({ ...RUN, ...over });

describe('parseRun', () => {
  it('takes a run, without what it does not know', () => {
    expect(parseRun({ ...RUN, extra: 1 })).toEqual(RUN);
  });

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['a string', 'run'],
    ['no id', { ...RUN, id: '' }],
    ['a long id', { ...RUN, id: 'x'.repeat(65) }],
    ['no play state', { ...RUN, playing: 1 }],
    ['tempo 0', { ...RUN, tempo: 0 }],
    ['tempo NaN', { ...RUN, tempo: NaN }],
    ['tempo 1e9', { ...RUN, tempo: 1e9 }],
    ['a swing out of range', { ...RUN, swing: -1 }],
    ['half a step in a bar', { ...RUN, stepsPerBar: 0.5 }],
    ['no steps in a bar', { ...RUN, stepsPerBar: 0 }],
    ['a negative step', { ...RUN, anchorStep: -1 }],
    ['an endless anchor', { ...RUN, anchorAt: Infinity }],
    ['no writer', { ...RUN, by: '1' }],
  ])('refuses %s', (_what, value) => {
    expect(parseRun(value)).toBeNull();
  });
});

describe('a count-in (#1812)', () => {
  it('is believed for as long as the run says it is, within reason', () => {
    const counted = run({ anchorAt: 16_000, leadMs: 16_000 });
    expect(nextBar(counted, 0, 100)).toEqual({ step: 0, at: 16_000 });
    expect(nextBar(run({ anchorAt: 16_000 }), 0, 100).at).toBeLessThan(2_200);
    expect(parseRun(counted)).toEqual(counted);
    for (const leadMs of [-1, 1e9, NaN, '16000']) expect(parseRun({ ...RUN, leadMs })).toEqual(RUN);
  });
});

describe('a song whose tempo changes (#1828)', () => {
  it('is taken with its key and its place in the song, or not at all', () => {
    const mapped = run({ songKey: 'abc', songStep: 32 });
    expect(parseRun(mapped)).toEqual(mapped);
    for (const bad of [{ songKey: 'abc' }, { songKey: 1, songStep: 0 }, { songKey: 'x'.repeat(65), songStep: 0 }, { songKey: 'a', songStep: 0.5 }]) {
      expect(parseRun({ ...RUN, ...bad })).toEqual(RUN);
    }
  });

  it('does not follow an unbelievable anchor for ever', () => {
    let walked = 0;
    const song: PlayedSong = {
      key: 'k', stepAt: (step) => step, isBar: (step) => step % 16 === 0,
      walkFrom: (from, pos) => {
        const walk = { absStep: from, pos, seconds: 0, advance: () => { walked++; walk.absStep++; walk.pos++; walk.seconds += 0.1; return false; } };
        return walk;
      },
    };
    const of = (over: Partial<RoomRun>) => SongRun.of(run({ songKey: 'k', songStep: 0, ...over }), song)!;
    expect(of({ anchorAt: -1e12 }).nextBar(0, 100)).toBeNull();
    expect(of({ anchorAt: 1e12 }).nextBar(0, 100)).toBeNull();
    expect(walked).toBeLessThanOrEqual(1_000_000);
    expect(of({ anchorAt: 0 }).nextBar(5000, 5100)).toMatchObject({ step: 64, songStep: 64 });
    expect(of({ anchorAt: 0, anchorStep: 10 }).dueAt(9)).toBeNull();
    expect(SongRun.of(run({ songKey: 'other', songStep: 0 }), song)).toBeNull();
  });
});

describe('nextBar', () => {
  // 120 BPM: a step is 125 ms, a bar 2 s.
  it('is the start of the run while that can still be made', () => {
    expect(nextBar(run(), 9_700, 9_900)).toEqual({ step: 0, at: 10_000 });
  });

  it('is the next bar once it cannot', () => {
    expect(nextBar(run(), 9_950, 10_001)).toEqual({ step: 16, at: 12_000 });
    expect(nextBar(run(), 16_100, 16_200)).toEqual({ step: 64, at: 18_000 });
    // Anchored in the middle of a bar, as after a tempo change.
    expect(nextBar(run({ anchorStep: 20 }), 10_000, 10_100)).toEqual({ step: 32, at: 11_500 });
  });

  it('is a bar from now when the run claims to start in an hour, or a year ago', () => {
    for (const anchorAt of [3.6e6, -1e12, 1e12]) {
      const { step, at } = nextBar(run({ anchorAt }), 0, 100);
      expect(at).toBeGreaterThanOrEqual(100);
      expect(at).toBeLessThanOrEqual(2100);
      expect(step % 16).toBe(0);
      expect(step).toBeGreaterThanOrEqual(0);
    }
  });

  it('is always a bar line of the run, in reach, and no later than it has to be', () => {
    const runs = fc.record({
      id: fc.constant('r'),
      playing: fc.constant(true),
      tempo: fc.double({ min: 30, max: 300, noNaN: true }),
      swing: fc.double({ min: 0, max: 100, noNaN: true }),
      stepsPerBar: fc.constantFrom(1, 7, 8, 12, 14, 15, 16, 20, 256),
      anchorStep: fc.nat(100_000),
      anchorAt: fc.double({ min: -1e8, max: 1e8, noNaN: true }),
      by: fc.nat(),
    });
    fc.assert(fc.property(runs, fc.double({ min: 0, max: 1e7, noNaN: true }), fc.integer({ min: 0, max: 500 }), (r, now, lead) => {
      const earliest = now + lead;
      const { step, at } = nextBar(r, now, earliest);
      const zero = r.anchorAt - stepOffsetMs(r, r.anchorStep);
      const barMs = r.stepsPerBar * (60_000 / (r.tempo * 4));
      const longest = barMs * (1 + swingPercentToClock(r.swing) / 2);
      expect(step).toBeGreaterThanOrEqual(0);
      expect(step % r.stepsPerBar).toBe(0);
      expect(at).toBeGreaterThanOrEqual(earliest);
      expect(at).toBeLessThanOrEqual(Math.max(earliest, now + MAX_START_AHEAD_MS + barMs) + longest);
      if (r.anchorAt <= earliest) {
        expect(at).toBeLessThanOrEqual(earliest + longest + 1e-3);
        // The very step the run's own grid has there.
        expect(Math.abs(zero + stepOffsetMs(r, step) - at)).toBeLessThan(1e-3);
      }
    }), { numRuns: 2000 });
  });
});
