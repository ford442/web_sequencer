import { describe, expect, it } from 'vitest';
import { convertAISong } from '../../AISongImporter';
import type { AISongData } from '../../types';
import { ConversionLog } from '../conversionLog';
import { aiSongToStoreEdits } from '../storeEdits';

const lane = (parameter: string) => ({
  target: 'synthA' as const, parameter, steps: [0, ...Array<null>(31).fill(null)], interpolation: 'linear' as const,
});
const song = {
  meta: { version: '1.0', title: 'T', author: 'A', generator: 'test', prompt: 'p', timestamp: '2026-01-01T00:00:00Z', tags: [] },
  globals: { tempo: 128 },
  tracks: { synthA: { notes: [{ step: 0, note: 'C3', accent: true }, { step: 1, note: 'H9' }] } },
  automation: [lane('filterCutoff'), lane('filterResonance')],
} as unknown as AISongData;

const edits = (input: AISongData) => {
  let n = 0;
  return aiSongToStoreEdits(input, { log: new ConversionLog(), newLaneId: () => `lane-${n++}` });
};

describe('aiSongToStoreEdits', () => {
  it('is pure: same song, same edits, input untouched', () => {
    const before = JSON.stringify(song);
    const first = edits(song);
    expect(edits(song)).toEqual(first);
    expect(first.song.automationLanes?.map((l) => l.id)).toEqual(['lane-0', 'lane-1']);
    expect(JSON.stringify(song)).toBe(before);
  });

  it('is what the importer hands the app, lane ids aside', () => {
    const imported = convertAISong(song);
    if (!imported.success) throw new Error(JSON.stringify(imported.error));
    const { song: direct, report } = edits(song);
    const bare = (s: typeof direct) => ({ ...s, automationLanes: s.automationLanes?.map((l) => ({ ...l, id: '' })) });
    expect(bare(imported.song)).toEqual(bare(direct));
    expect(imported.report).toEqual(report);
    expect(report.warnings).toEqual(['Invalid note "H9" in synthA']);
  });
});
