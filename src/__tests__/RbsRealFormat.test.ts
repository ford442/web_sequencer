/**
 * The RBS 4.x file as ReBirth reads it (docs/audio-engine/RBS_IMPORT_PIPELINE.md).
 *
 * Everything above the last block is checked against the published layout, not
 * against Hyphon's own reader: a writer and a reader that agree with each other
 * proved nothing when both were wrong. The last block runs over real songs when
 * `RBS_REAL_SONGS_DIR` names a folder of them (they are not committed).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Note, PartSequence } from '../types';
import { RbsParser } from '../importers/rbs/RbsParser';
import { RbsImporter } from '../importers/rbs/RbsImporter';
import { RbsExporter } from '../importers/rbs/RbsExporter';
import { decodeTrakPayload, encodeTrakPayload } from '../importers/rbs/trakCodec';
import { convertTb303ToPartSequence } from '../importers/rbs/importer/patternConversion';
import { chooseTb303Tune, encodeTb303Bar, opensWithSlide, readTb303Bar } from '../importers/rbs/tb303Export';
import { encodeDevlTb303Step } from '../importers/rbs/iffBuilder';
import { parseDevlTb303Step } from '../importers/rbs/devlLayout';
import { tuneToSemitones } from '../importers/rbs/rebirthFormat';
import type { ImporterContext } from '../importers/rbs/importer/importerContext';
import type { HyphonSong, RbsImportOptions, Tb303Step } from '../importers/rbs/types';

const ascii = (bytes: Uint8Array, at: number) => String.fromCharCode(...bytes.slice(at, at + 4));
const u32 = (bytes: Uint8Array, at: number) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(at, false);

interface Chunk { id: string; payload: Uint8Array; children: Chunk[] }

/** A strict IFF walk: a `CAT ` chunk is named by its form type. */
function chunks(bytes: Uint8Array, from = 0, to = bytes.length): Chunk[] {
  const out: Chunk[] = [];
  for (let at = from; at < to; ) {
    const size = u32(bytes, at + 4);
    const payload = bytes.subarray(at + 8, at + 8 + size);
    const isCat = ascii(bytes, at) === 'CAT ';
    out.push({
      id: isCat ? ascii(bytes, at + 8) : ascii(bytes, at),
      payload,
      children: isCat ? chunks(payload, 4) : [],
    });
    at += 8 + size + (size % 2);
  }
  return out;
}

const note = (name: string, extra: Partial<Note> = {}): Note => ({ note: name, velocity: 0.75, length: 1, ...extra });

function sequence(notes: Record<number, Note>): PartSequence {
  const steps = Array<Note | null>(16).fill(null);
  for (const [step, value] of Object.entries(notes)) steps[Number(step)] = value;
  return { steps };
}

function song(partA: PartSequence, partB = sequence({}), extra: Partial<HyphonSong> = {}): HyphonSong {
  const silent = sequence({});
  const synth = { waveform: '303-saw', filterCutoff: 800, filterResonance: 8, decay: 0.3, volume: 0.8, filterMode: 0.5 };
  return {
    version: 1,
    metadata: { name: 'Format Test', importedFrom: 'rbs', importedAt: new Date(0) },
    tempo: 140,
    timeSignature: [4, 4],
    swing: 50,
    pattern: { partA, partB, bass2: silent, kick: silent, snare: silent, closedHat: silent, openHat: silent, sampler: [] },
    params: { synthA: synth, synthB: synth, bass2: synth, kick: {}, snare: {}, closedHat: {}, openHat: {} },
    ...extra,
  } as unknown as HyphonSong;
}

const exportPattern = (s: HyphonSong) => new RbsExporter({ tb303BSource: 'partB' }).exportToBytes(s);

/** The 16 `[tone, flags]` pairs of a 303's first pattern, read straight from the file. */
function steps303(file: Uint8Array, device: 0 | 1 = 0): Array<[number, number]> {
  const devl = chunks(file)[0].children.find((c) => c.id === 'DEVL')!;
  const payload = devl.children.filter((c) => c.id === '303 ')[device].payload;
  return Array.from({ length: 16 }, (_, s) => [payload[11 + s * 2], payload[12 + s * 2]]);
}

const context = (): ImporterContext => ({
  options: {} as RbsImportOptions,
  stepStats: { slideCount: 0, accentCount: 0, tieCount: 0, totalSteps: 0 },
});

/** What each step sounds like once written and read back, TUNE applied. */
function sounding(steps: Tb303Step[], transpose: number): Array<string | null> {
  return steps.map((step) => {
    const read = parseDevlTb303Step(step.index, ...encodeDevlTb303Step(step));
    if (read.note < 0) return null;
    return `${(read.octave + 1) * 12 + read.note + transpose}${read.accent ? ' accent' : ''}`;
  });
}

describe('RBS 4.x layout', () => {
  const file = exportPattern(song(sequence({ 0: note('C2') }))).bytes;
  const root = chunks(file);

  it('is one CAT RB40 with HEAD, GLOB, USRI, DEVL, TRKL at their fixed sizes', () => {
    expect(root).toHaveLength(1);
    expect(u32(file, 4) + 8).toBe(file.length);
    expect(root[0].id).toBe('RB40');
    expect(root[0].children.map((c) => c.id)).toEqual(['HEAD', 'GLOB', 'USRI', 'DEVL', 'TRKL']);
    expect(root[0].children.slice(0, 3).map((c) => c.payload.length)).toEqual([256, 512, 712]);
    const devl = root[0].children[3].children;
    expect(devl.map((c) => [c.id, c.payload.length])).toEqual([
      ['MIXR', 64], ['DELY', 8], ['PCF ', 12], ['DIST', 8], ['COMP', 8],
      ['303 ', 1097], ['303 ', 1097], ['808 ', 6238], ['909 ', 6239],
    ]);
  });

  it('writes the [T[T magic, version 4.2 and the song name', () => {
    const [head, , usri] = root[0].children;
    expect([...head.payload.slice(0, 7)]).toEqual([0x5b, 0x54, 0x5b, 0x54, 0xbc, 4, 2]);
    expect(new TextDecoder().decode(usri.payload.slice(0, 11))).toBe('Format Test');
  });

  it('opens each of the nine TRAK tracks with tick-0 events, big-endian counted', () => {
    const tracks = root[0].children[4].children;
    expect(tracks).toHaveLength(9);
    const counts = tracks.map((t) => u32(t.payload, 0));
    // Mixer 2 + 4×4, two 303s 9, 808 29, 909 30, delay 5, dist 3, PCF 7, comp 3.
    expect(counts).toEqual([18, 9, 9, 29, 30, 5, 3, 7, 3]);
    for (const [i, track] of tracks.entries()) {
      expect(track.payload.length, `track ${i}`).toBe(4 + counts[i] * 3);
    }
  });

  it('leaves every pattern it does not use as sixteen rests', () => {
    const tb303 = root[0].children[3].children[5].payload;
    expect(tb303[2]).toBe(64); // TUNE centred
    for (let p = 1; p < 32; p++) {
      const at = 9 + p * 34;
      expect(tb303[at + 1]).toBe(16);
      expect([...tb303.slice(at + 2, at + 34)].filter((_, i) => i % 2 === 1)).toEqual(Array(16).fill(0x10));
    }
  });
});

describe('TRAK codec', () => {
  it('writes multi-byte deltas most significant first, in 32nd notes', () => {
    const payload = encodeTrakPayload([
      { tick: 0, ctrl: 1, value: 2 },
      { tick: 200 * 24, ctrl: 3, value: 4 },
    ]);
    expect([...payload]).toEqual([0, 0, 0, 2, 0, 1, 2, 0x81, 0x48, 3, 4]);
    expect(decodeTrakPayload(payload, 100).map((e) => e.tick)).toEqual([0, 4800]);
  });
});

describe('TB-303 notes', () => {
  it('counts tones from C2, with transpose flags either side', () => {
    const { bytes } = exportPattern(song(sequence({
      0: note('C2'), 1: note('A1'), 2: note('C#3'), 3: note('C4'),
    })));
    expect(steps303(bytes).slice(0, 5)).toEqual([[0, 0], [9, 8], [1, 4], [12, 4], [0, 0x10]]);
  });

  it('flags the step before the note a Hyphon slide lands on', () => {
    const { bytes, warnings } = exportPattern(song(sequence({ 0: note('C2'), 1: note('E2', { slide: true }) })));
    expect(steps303(bytes).slice(0, 3)).toEqual([[0, 1], [4, 0], [0, 0x10]]);
    expect(warnings).toEqual([]);
  });

  it('ties a long note over flagged steps of the same pitch', () => {
    const { bytes } = exportPattern(song(sequence({ 0: note('C2', { length: 3 }) })));
    expect(steps303(bytes).slice(0, 4)).toEqual([[0, 1], [0, 1], [0, 0], [0, 0x10]]);
  });

  it('reports a slide that has no held note to start from', () => {
    const { bytes, warnings } = exportPattern(song(sequence({ 0: note('C2'), 4: note('E2', { slide: true }) })));
    expect(steps303(bytes)[0]).toEqual([0, 0]);
    expect(warnings.join()).toMatch(/1 slide/);
  });

  it('moves TUNE to reach notes outside three octaves, and reads them back where they were', async () => {
    const line = sequence({ 0: note('A3'), 4: note('A4') });
    const { bytes, warnings } = exportPattern(song(sequence({}), line));
    const devl = chunks(bytes)[0].children[3].children;
    expect(devl[6].payload[2]).toBe(127); // +12
    expect(warnings).toEqual([]);

    const parsed = await new RbsParser().parseBytes(bytes);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const back = new RbsImporter({ expandTo32Steps: false }).convertToHyphonSong(parsed.data).song;
    expect(back.pattern.partB.steps.filter(Boolean).map((n) => n!.note)).toEqual(['A3', 'A4']);
  });

  it('brings slides, ties, accents and pitches back from a round trip', async () => {
    const line = sequence({
      0: note('A1', { velocity: 1, length: 2 }),
      1: note('C2', { slide: true }),
      4: note('E2', { length: 3 }),
      15: note('G2', { length: 2 }),
    });
    line.steps[0] = note('A1', { velocity: 1, length: 2, slide: false });
    const parsed = await new RbsParser().parseBytes(exportPattern(song(line)).bytes);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const back = new RbsImporter({ expandTo32Steps: false }).convertToHyphonSong(parsed.data).song.pattern.partA.steps;
    expect(back.flatMap((n, step) => (n ? [[step, n.note, n.velocity, n.length, n.slide]] : []))).toEqual([
      [0, 'A1', 1, 2, false],
      [1, 'C2', 0.75, 1, true],
      [4, 'E2', 0.75, 3, false],
      [15, 'G2', 0.75, 1, false],
    ]);
  });
});

describe('older Hyphon exports', () => {
  it('are refused with a message saying to export again', async () => {
    const bytes = exportPattern(song(sequence({ 0: note('C2') }))).bytes.slice();
    const head = bytes.indexOf(0x5b, 12);
    bytes.set(new TextEncoder().encode('ReBirth RB-338 v2.0\0'), head);
    const parsed = await new RbsParser().parseBytes(bytes);
    expect(parsed).toMatchObject({ success: false });
    if (!parsed.success) expect(JSON.stringify(parsed.error)).toContain('Export it again');
  });
});

const REAL_DIR = process.env.RBS_REAL_SONGS_DIR;
const realSongs = REAL_DIR && existsSync(REAL_DIR)
  ? readdirSync(REAL_DIR).filter((name) => name.toLowerCase().endsWith('.rbs'))
  : [];

describe.skipIf(realSongs.length === 0)('real ReBirth songs (RBS_REAL_SONGS_DIR)', () => {
  it.each(realSongs)('%s: reads, imports, exports and keeps every 303 note', async (name) => {
    const parsed = await new RbsParser().parseBytes(new Uint8Array(readFileSync(join(REAL_DIR!, name))), { filename: name });
    expect(parsed.success, JSON.stringify(parsed)).toBe(true);
    if (!parsed.success) return;

    const banks = parsed.data.songData!.patternBanks;
    for (const [slot, pattern] of [...banks.tb303A, ...banks.tb303B].entries()) {
      const bar = readTb303Bar(convertTb303ToPartSequence(context(), pattern, 16, false), true);
      const tune = chooseTb303Tune([bar]);
      const before = sounding(pattern.steps, tuneToSemitones(pattern.tune ?? 64));
      const after = sounding(encodeTb303Bar(bar, tune, opensWithSlide(bar)), tune);
      before.forEach((step, i) => {
        if (step !== null) expect(after[i], `pattern ${slot} step ${i + 1}`).toBe(step);
      });
    }

    const imported = new RbsImporter({ expandTo32Steps: false }).convertToHyphonSong(parsed.data).song;
    const { bytes } = new RbsExporter({ mode: 'song', tb303BSource: 'partB' }).exportToBytes(imported);
    const again = await new RbsParser().parseBytes(bytes);
    expect(again.success).toBe(true);
    if (!again.success) return;
    expect(again.data.songData!.glob.tempo).toBeCloseTo(parsed.data.songData!.glob.tempo, 2);
  }, 60_000);
});
