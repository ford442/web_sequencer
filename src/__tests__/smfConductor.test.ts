/** The conductor track of a MIDI file and the song's tempo map (#1828). */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createTempoMap } from '@/arrangement/tempoMap';
import { smfImportToSavedSong } from '@/hooks/useSongStorage/migrate';
import { convertToHyphonSong, hyphonSongFromSavedDataForSmf, parseSmfBytes, SmfExporter, type ParsedSmf } from '@/importers/smf';
import { bpmToMicroseconds, microsecondsToBpm, smfTempoEvents } from '@/importers/smf/conductor';
import type { SavedSongData } from '@/types';
import { buildSmf, TrackBuilder } from './smf/smfBinaryBuilder';

const PPQ = 480;
const BAR = PPQ * 4;

function parse(bytes: Uint8Array): ParsedSmf {
  const result = parseSmfBytes(bytes, { filename: 'song.mid' });
  if (!result.success) throw new Error(JSON.stringify(result.error));
  return result.data;
}

function roundTrip(bytes: Uint8Array): { song: SavedSongData; bytes: Uint8Array; warnings: string[] } {
  const { song, report } = convertToHyphonSong(parse(bytes));
  const saved = smfImportToSavedSong(song, {} as SavedSongData['params']);
  const out = new SmfExporter().exportToBytes(hyphonSongFromSavedDataForSmf(saved), { useSongMode: true });
  if (!out.bytes) throw new Error(out.error);
  return { song: saved, bytes: out.bytes, warnings: [...report.warnings, ...out.warnings] };
}

/** The first MTrk of a file. */
function conductorBytes(bytes: Uint8Array): number[] {
  const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(18);
  return [...bytes.slice(14, 22 + length)];
}

const notes = () => {
  const track = new TrackBuilder();
  for (let i = 0; i < 40; i++) track.noteOn(i === 0 ? 0 : PPQ - 100, 0, 60 + (i % 12), 100).noteOff(100, 0, 60 + (i % 12));
  return track.endOfTrack();
};

it('three tempo changes and 4/4 → 3/4 → 4/4 import, and export to the same conductor track', () => {
  const conductor = new TrackBuilder()
    .tempo(0, 500_000).timeSignature(0, 4, 4)
    .tempo(BAR, 666_667) // 90 BPM, bar 2
    .timeSignature(BAR, 3, 4) // bar 3
    .tempo(PPQ * 3, 410_959) // 146 BPM, bar 4
    .timeSignature(PPQ * 3, 4, 4) // bar 5
    .tempo(PPQ * 1.5, 480_123) // inside bar 5
    .endOfTrack();
  const file = buildSmf({ format: 1, ppq: PPQ, tracks: [conductor, notes()] });
  const { song, bytes, warnings } = roundTrip(file);

  expect(song).toMatchObject({ version: 9, tempo: 120, timeSignature: [4, 4] });
  expect(song.tempoMap!.tempo).toMatchObject([{ beat: 4, bpm: 90 }, { beat: 11, bpm: 146 }, { beat: 15.5 }]);
  expect(song.tempoMap!.meter).toMatchObject([{ bar: 2, numerator: 3, denominator: 4 }, { bar: 4, numerator: 4, denominator: 4 }]);
  expect(warnings).toEqual([]);
  expect(conductorBytes(bytes)).toEqual(conductorBytes(file));
  const starts = (parsed: ParsedSmf) => parsed.notes.map((n) => [n.startTick, n.note]);
  expect(starts(parse(bytes))).toEqual(starts(parse(file)));
});

it('a file with one tempo and one meter has no map, and its tempo is a whole number as before', () => {
  const file = buildSmf({ format: 1, ppq: PPQ, tracks: [new TrackBuilder().tempo(0, 497_925).timeSignature(0, 3, 4).endOfTrack(), notes()] });
  const { song } = roundTrip(file);
  expect(song).toMatchObject({ version: 8, tempo: 121, timeSignature: [3, 4] });
  expect(song).not.toHaveProperty('tempoMap');
});

describe('reading', () => {
  const read = (conductor: TrackBuilder) =>
    convertToHyphonSong(parse(buildSmf({ format: 1, ppq: PPQ, tracks: [conductor.endOfTrack(), notes()] })));

  it('moves a time signature inside a bar to the next bar line, and says so', () => {
    const { song, report } = read(new TrackBuilder().timeSignature(0, 4, 4).timeSignature(BAR + 100, 3, 4).timeSignature(BAR - 100 + PPQ * 3, 4, 4));
    expect(song.tempoMap!.meter).toMatchObject([{ bar: 2, numerator: 3 }, { bar: 3, numerator: 4 }]);
    expect(report.warnings).toEqual([expect.stringContaining('next bar line')]);
  });

  it('starts in 4/4 when the first time signature comes later, and skips one that has no grid', () => {
    const { song, report } = read(new TrackBuilder().timeSignature(BAR, 5, 32).timeSignature(BAR, 3, 4));
    expect(song.timeSignature).toEqual([4, 4]);
    expect(song.tempoMap!.meter).toMatchObject([{ bar: 2, numerator: 3, denominator: 4 }]);
    expect(report.warnings.join()).toContain('5/32');
  });

  it('finds the tempo on tick 0 in whatever track it is', () => {
    const file = buildSmf({ format: 1, ppq: PPQ, tracks: [new TrackBuilder().tempo(BAR, 400_000).endOfTrack(), new TrackBuilder().tempo(0, 600_000).endOfTrack(), notes()] });
    expect(convertToHyphonSong(parse(file)).song).toMatchObject({ tempo: 100, tempoMap: { tempo: [{ beat: 4, bpm: 150 }] } });
  });

  it('brings tempos into the range Hyphon plays, and says so', () => {
    const { song, report } = read(new TrackBuilder().tempo(0, 500_000).tempo(BAR, 100_000));
    expect(song.tempoMap!.tempo).toMatchObject([{ bpm: 300 }]);
    expect(report.warnings).toEqual([expect.stringContaining('30–300')]);
  });
});

describe('writing', () => {
  it('every tempo of a file is written back as the microseconds it was read from', () => {
    fc.assert(fc.property(fc.integer({ min: 200_000, max: 2_000_000 }), (us) => {
      expect(bpmToMicroseconds(microsecondsToBpm(us))).toBe(us);
    }));
    expect(microsecondsToBpm(bpmToMicroseconds(127.5))).toBe(127.5);
  });

  it('writes a ramp per 16th note, each within a microsecond or two of the map', () => {
    const tempoMap = { tempo: [
      { id: 'a', beat: 4, bpm: 90, curve: 'ramp' as const }, { id: 'b', beat: 20.1, bpm: 171, curve: 'step' as const },
    ], meter: [] };
    const map = createTempoMap({ tempo: 120, tempoMap });
    const { events, ramps } = smfTempoEvents(120, tempoMap, PPQ);
    expect(ramps).toBe(1);
    expect(events).toHaveLength(1 + 65 + 1);
    let us = 0;
    events.forEach((event, i) => {
      expect(Math.abs(us - map.beatToSeconds(event.tick / PPQ) * 1e6)).toBeLessThan(2);
      const next = events[i + 1];
      if (next) us += ((next.tick - event.tick) / PPQ) * event.microsecondsPerQuarter;
    });
  });

  it('leaves the map out of a pattern', () => {
    const file = buildSmf({ format: 1, ppq: PPQ, tracks: [new TrackBuilder().tempo(0, 500_000).tempo(BAR, 400_000).endOfTrack(), notes()] });
    const saved = smfImportToSavedSong(convertToHyphonSong(parse(file)).song, {} as SavedSongData['params']);
    const out = new SmfExporter().exportToBytes(hyphonSongFromSavedDataForSmf(saved), { useSongMode: false });
    expect(parse(out.bytes!).tempoMap).toHaveLength(1);
  });
});
