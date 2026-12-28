/** Parameter locks in the files a song can become: the AI song, `.rbs`, and the flattened song. */
import { describe, expect, it } from 'vitest';
import { AISongImporter } from '../importers/ai-song/AISongImporter';
import { exportAISong } from '../importers/ai-song/exportAISong';
import { validateAISongData, type AISongData } from '../importers/ai-song/types';
import { RbsExporter, hyphonSongFromSavedData } from '../importers/rbs/RbsExporter';
import { RbsParser } from '../importers/rbs/RbsParser';
import { TICKS_PER_BAR, TICKS_PER_STEP, TRAK_TRACK_INDEX } from '../importers/rbs/types';
import { TB303_TRAK_CONTROLLER } from '../importers/rbs/trakControllers';
import { listLocks, locksAt } from '../sequencer/paramLocks/locks';
import type { PartSequence, SavedSongData } from '../types';

const LOCKS = [
  { step: 0, target: 'synthA', parameter: 'filterCutoff', value: 0.9 },
  { step: 4, target: 'synthA', parameter: 'filterCutoff', value: 0.1 },
  { step: 2, target: 'kick', parameter: 'pitch', value: 0.5 },
  { step: 3, target: 'sampler', parameter: 'playbackSpeed', value: 0.25, bank: 2 },
] as const;

const notes = Array.from({ length: 16 }, (_, step) => ({ step, note: 'C3' }));

const aiSong = (): AISongData => ({
  meta: { title: 'Locks', author: 'tests', version: '1.1', createdAt: '2026-01-01T00:00:00Z', generator: 'tests', prompt: 'locks' },
  globals: { tempo: 120, stepCount: 16 },
  patterns: {
    A: { tracks: { synthA: { notes, params: { waveform: '303-saw', filterCutoff: 1600 } }, kick: Array<boolean>(16).fill(true), sampler: [{ bankIndex: 2, steps: notes }] }, locks: [...LOCKS] },
    B: { tracks: { synthA: { notes } } },
  },
  song: [{ synthA: 'A', kick: 'A', sampler: 'A' }, { synthA: 'B', kick: 'A', sampler: 'A' }, { synthA: 'A', kick: 'A', sampler: 'A' }],
});

function convert(song: AISongData): SavedSongData {
  const result = new AISongImporter().convert(song, { strict: true });
  if (!result.success || !result.song) throw new Error(JSON.stringify(result));
  return result.song;
}

describe('AI song', () => {
  it('puts each lock on its pattern\'s slot, and the export says them back', () => {
    const song = convert(aiSong());
    const storage = song.trackStorage as Record<string, unknown[]>;
    expect(listLocks('partA', storage.partA[0] as PartSequence).map((l) => [l.step, l.value])).toEqual([[0, 0.9], [4, 0.1]]);
    expect(storage.partA[1]).not.toHaveProperty('locks');
    expect(locksAt((storage.sampler[0] as PartSequence[])[2], 3)).toEqual({ playbackSpeed: 0.25 });

    const { song: out, losses } = exportAISong(song);
    expect(losses).toEqual([]);
    expect(validateAISongData(out)).toEqual({ valid: true });
    expect(out.patterns!.slot0.locks).toEqual(expect.arrayContaining([...LOCKS]));
    expect(out.patterns!.slot0.locks).toHaveLength(LOCKS.length);
    expect(out.patterns!.slot1.locks).toBeUndefined();
  });

  it('a one-pattern song with locks is written as v1.1', () => {
    const v11: AISongData = { ...aiSong(), globals: { tempo: 120 }, patterns: undefined, song: undefined, tracks: { synthA: { notes } }, locks: [{ ...LOCKS[0], smooth: true }] };
    delete v11.patterns;
    delete v11.song;
    const song = { ...convert(v11), arrangement: undefined, songStructure: [] } as SavedSongData;
    const { song: out } = exportAISong(song);
    expect(out.meta.version).toBe('1.1');
    expect(out.locks).toEqual([{ ...LOCKS[0], smooth: true }]);
  });

  it.each([
    ['a step past the pattern', { ...LOCKS[0], step: 16 }, 'patterns.A.locks[0].step'],
    ['an unknown target', { ...LOCKS[0], target: 'master' }, 'patterns.A.locks[0].target'],
    ['a knob the target has not', { ...LOCKS[0], parameter: 'waveform' }, 'patterns.A.locks[0].parameter'],
    ['a lane-style 0–127 value', { ...LOCKS[0], value: 64 }, 'patterns.A.locks[0].value'],
    ['a bank off the sampler', { ...LOCKS[0], bank: 1 }, 'patterns.A.locks[0].bank'],
  ])('refuses %s', (_name, lock, field) => {
    const song = aiSong();
    song.patterns!.A.locks = [lock as never];
    const result = validateAISongData(song);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toMatchObject({ field });
  });

  it('refuses locks in a v1.0 file, and beside patterns', () => {
    const beside = { ...aiSong(), locks: [...LOCKS] };
    expect(validateAISongData(beside)).toMatchObject({ valid: false, error: { field: 'locks' } });
    const v10 = { ...aiSong(), meta: { ...aiSong().meta, version: '1.0' as const }, globals: { tempo: 120 }, tracks: {}, locks: [...LOCKS] };
    const { patterns: _p, song: _s, ...rest } = v10;
    expect(validateAISongData(rest)).toMatchObject({ valid: false, error: { field: 'locks' } });
  });
});

describe('.rbs export', () => {
  async function exportedCutoffs(change: (song: SavedSongData) => void = () => {}) {
    const saved = convert(aiSong());
    change(saved);
    const { bytes, warnings } = new RbsExporter({ mode: 'song' }).exportToBytes(hyphonSongFromSavedData(saved, { isSongModeActive: true }));
    const parsed = await new RbsParser().parseBytes(bytes);
    if (!parsed.success || !parsed.data.songData) throw new Error('did not parse');
    const track = parsed.data.songData.tracks.find((t) => t.trackIndex === TRAK_TRACK_INDEX.TB303_1);
    const events = (track?.events ?? []).filter((e) => e.controllerId === TB303_TRAK_CONTROLLER.CUTOFF);
    return { cutoffs: events.map((e) => [e.absoluteTicks / TICKS_PER_STEP, e.value]), warnings };
  }

  it('writes TB-303 locks as knob moves on each bar that plays the pattern, and moves the knob back', async () => {
    const { cutoffs, warnings } = await exportedCutoffs();
    const patch = cutoffs[1][1];
    const bar = TICKS_PER_BAR / TICKS_PER_STEP;
    expect(cutoffs).toEqual([0, 2].flatMap((b) => [
      [b * bar, 114], [b * bar + 1, patch], [b * bar + 4, 13], [b * bar + 5, patch],
    ]));
    expect(warnings.join('\n')).toMatch(/Parameter locks not exported .*kick pitch/);
    expect(warnings.join('\n')).not.toMatch(/filterCutoff/);
  });

  it('a pattern export says what it leaves out', () => {
    const saved = convert(aiSong());
    const { warnings } = new RbsExporter({ mode: 'pattern' }).exportToBytes(hyphonSongFromSavedData(saved));
    expect(warnings.join('\n')).toMatch(/Parameter locks not exported .*partA filterCutoff/);
  });

  it('the knob goes back to where an automation lane has it', async () => {
    const { cutoffs } = await exportedCutoffs((song) => {
      song.automationLanes = [{
        id: 'l', target: 'synthA', parameter: 'filterCutoff', name: 'l', points: [{ step: 0, value: 0.5 }], interpolation: 'step', source: 'manual', scope: 'song', enabled: true,
      }];
    });
    expect(cutoffs[0]).toEqual([0, 114]);
    expect(cutoffs[1]).toEqual([1, 64]);
  });
});
