/**
 * Hyphon → SMF exporter.
 *
 * Writes one Standard MIDI File, format 1: a conductor track (tempo + time
 * signature) plus one note track per non-empty Hyphon track. Pattern-mode
 * export writes the current pattern as one loop (`stepCount` 16ths, 32 by
 * default) in the song's time signature;
 * song-mode export walks the full arrangement via `resolveSongTimeline` and
 * writes the concatenated result, so the file contains every measure in
 * `SongStructure` order, not just the currently-active pattern, and every
 * tempo and time signature change of the song's tempo map.
 */

import type { Arrangement, Pattern, PartSequence, Note } from '../../types';
import type { TrackKey } from '../../constants/appDefaults';
import { resolveSongTimeline } from '../../utils/songTimeline';
import { normalizeArrangement } from '../../arrangement/model';
import { noteToMidi, summarizeInvalidNoteNames, ticksPerStep, type TimeSignature } from '../../utils/musicTheory';
import { resolveSongMeter, type TrackLengths } from '../../utils/songMeter';
import { normalizeTempoMap } from '../../arrangement/tempoMap';
import type { SongTempoMap } from '../../types/song';
import { smfTempoEvents, smfTimeSignatures } from './conductor';
import { DEFAULT_PPQ } from './SmfParser';
import type { SmfTempoEvent, SmfTimeSignatureEvent } from './types';

// A step is always a 16th note, whatever the meter — matches the importer's convention.
const TICKS_PER_STEP = ticksPerStep(DEFAULT_PPQ);

const TRACK_CHANNEL: Record<Exclude<TrackKey, 'sampler'>, number> = {
  partA: 0,
  partB: 1,
  bass2: 2,
  kick: 9,
  snare: 9,
  closedHat: 9,
  openHat: 9,
};

const DRUM_GM_NOTE: Record<'kick' | 'snare' | 'closedHat' | 'openHat', number> = {
  kick: 36,
  snare: 38,
  closedHat: 42,
  openHat: 46,
};

function samplerChannel(bank: number): number {
  // Channels 0-2 are the melodic tracks, 9 is drums — skip both.
  const usable = [3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15];
  return usable[bank % usable.length];
}

export interface SmfExportInput {
  songStructure: Array<Record<TrackKey, number | null>>;
  /** Linear arrangement (#1342). When present, song-mode export walks its clips. */
  arrangement?: Arrangement;
  trackStorage: Record<TrackKey, (PartSequence | PartSequence[] | null)[]>;
  currentPattern: Pattern;
  tempo: number;
  /** Written to the conductor track; absent = 4/4. */
  timeSignature?: TimeSignature;
  /** Tempo and meter changes, written in song mode (#1828). */
  tempoMap?: SongTempoMap;
  /** Song pattern length in 16th steps (each measure's length); absent = 32. */
  stepCount?: number;
  /** Per-track loop lengths, tiled into each measure like live playback. */
  trackLengths?: TrackLengths;
}

export interface SmfExportOptions {
  useSongMode: boolean;
}

export interface SmfExportResult {
  success: boolean;
  bytes?: Uint8Array;
  blob?: Blob;
  error?: string;
  warnings: string[];
}

interface RawMidiEvent {
  tick: number;
  /** Sort priority within the same tick: note-offs before note-ons, so a retrigger doesn't overlap. */
  order: number;
  bytes: number[];
}

class ByteWriter {
  private bytes: number[] = [];

  u8(v: number): this {
    this.bytes.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    this.bytes.push((v >> 8) & 0xff, v & 0xff);
    return this;
  }
  u32(v: number): this {
    this.bytes.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
    return this;
  }
  str(s: string): this {
    for (let i = 0; i < s.length; i++) this.bytes.push(s.charCodeAt(i) & 0xff);
    return this;
  }
  raw(bytes: number[]): this {
    this.bytes.push(...bytes);
    return this;
  }
  varint(value: number): this {
    let v = value >>> 0;
    const stack = [v & 0x7f];
    v >>>= 7;
    while (v > 0) {
      stack.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    stack.reverse();
    this.bytes.push(...stack);
    return this;
  }
  toUint8Array(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
  get length(): number {
    return this.bytes.length;
  }
}

function writeChunk(id: string, body: ByteWriter): ByteWriter {
  const out = new ByteWriter();
  out.str(id).u32(body.length).raw(Array.from(body.toUint8Array()));
  return out;
}

/**
 * `skipped` collects `name → steps` for every non-blank name that is not a
 * note: those voices are left out of the file (never written as note 0) and
 * the export says so. A blank name is no note on that voice — a rest.
 */
function noteEventsForSequence(
  steps: (Note | null)[],
  channel: number,
  gmNoteOverride?: number,
  skipped?: Map<string, number>,
): RawMidiEvent[] {
  const events: RawMidiEvent[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step) continue;
    const microtiming = step.microtiming ?? 0;
    const startTick = Math.round(i * TICKS_PER_STEP + microtiming * TICKS_PER_STEP);
    const lengthSteps = Math.max(1, step.length ?? 1);
    const endTick = startTick + Math.round(lengthSteps * TICKS_PER_STEP);
    const velocity = Math.max(1, Math.min(127, Math.round((step.velocity ?? 1) * 127)));

    const pitches: number[] = [];
    if (gmNoteOverride != null) {
      pitches.push(gmNoteOverride);
    } else {
      for (const name of step.chord && step.chord.length > 0 ? step.chord : [step.note]) {
        const midi = noteToMidi(name); // 0..127, or null
        if (midi !== null) pitches.push(midi);
        else if (skipped && name && name.trim() !== '') skipped.set(name, (skipped.get(name) ?? 0) + 1);
      }
    }

    for (const midi of pitches) {
      events.push({ tick: startTick, order: 1, bytes: [0x90 | channel, midi, velocity] });
      events.push({ tick: endTick, order: 0, bytes: [0x80 | channel, midi, 0] });
    }
  }
  return events;
}

function buildNoteTrack(name: string, events: RawMidiEvent[]): ByteWriter {
  const body = new ByteWriter();
  body.varint(0).u8(0xff).u8(0x03).varint(name.length).str(name);

  const sorted = [...events].sort((a, b) => (a.tick - b.tick) || (a.order - b.order));
  let lastTick = 0;
  for (const ev of sorted) {
    body.varint(Math.max(0, ev.tick - lastTick));
    body.raw(ev.bytes);
    lastTick = ev.tick;
  }
  body.varint(0).u8(0xff).u8(0x2f).varint(0);
  return writeChunk('MTrk', body);
}

function buildConductorTrack(tempos: SmfTempoEvent[], meters: SmfTimeSignatureEvent[]): ByteWriter {
  const u24 = (v: number) => [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
  const events: RawMidiEvent[] = [
    ...tempos.map((t) => ({ tick: t.tick, order: 0, bytes: [0xff, 0x51, 3, ...u24(t.microsecondsPerQuarter)] })),
    ...meters.map((m) => ({
      tick: m.tick, order: 1,
      bytes: [0xff, 0x58, 4, m.numerator, Math.round(Math.log2(Math.max(1, m.denominator))), 24, 8],
    })),
  ].sort((a, b) => (a.tick - b.tick) || (a.order - b.order));

  const body = new ByteWriter();
  let lastTick = 0;
  for (const ev of events) {
    body.varint(ev.tick - lastTick).raw(ev.bytes);
    lastTick = ev.tick;
  }
  body.varint(0).u8(0xff).u8(0x2f).varint(0);
  return writeChunk('MTrk', body);
}

export class SmfExporter {
  exportToBytes(input: SmfExportInput, options: SmfExportOptions): SmfExportResult {
    const warnings: string[] = [];
    try {
      const meter = { stepCount: input.stepCount, trackLengths: input.trackLengths };
      const timeline = options.useSongMode
        ? resolveSongTimeline(
            input.songStructure as ({ [key in TrackKey]: number | null })[],
            input.trackStorage,
            input.currentPattern,
            true,
            meter,
            input.arrangement,
          )
        : resolveSongTimeline([], input.trackStorage, input.currentPattern, false, meter);

      const noteTrackChunks: ByteWriter[] = [];
      const skippedNotes = new Map<string, number>();

      (['partA', 'partB', 'bass2'] as const).forEach((key) => {
        const seq = timeline.sequences[key];
        if (!seq.steps.some((s) => s !== null)) return;
        const events = noteEventsForSequence(seq.steps, TRACK_CHANNEL[key], undefined, skippedNotes);
        noteTrackChunks.push(buildNoteTrack(key, events));
      });

      const drumEvents: RawMidiEvent[] = [];
      (['kick', 'snare', 'closedHat', 'openHat'] as const).forEach((key) => {
        const seq = timeline.sequences[key];
        drumEvents.push(...noteEventsForSequence(seq.steps, 9, DRUM_GM_NOTE[key]));
      });
      if (drumEvents.length > 0) {
        noteTrackChunks.push(buildNoteTrack('drums', drumEvents));
      }

      timeline.sequences.sampler.forEach((seq, bank) => {
        if (!seq.steps.some((s) => s !== null)) return;
        const channel = samplerChannel(bank);
        const events = noteEventsForSequence(seq.steps, channel, undefined, skippedNotes);
        noteTrackChunks.push(buildNoteTrack(`sampler ${bank}`, events));
      });

      if (noteTrackChunks.length === 0) {
        warnings.push('Nothing to export — every track is empty.');
      }
      const skippedWarning = summarizeInvalidNoteNames(skippedNotes);
      if (skippedWarning) warnings.push(skippedWarning);

      // The map belongs to the song; a pattern on its own plays at the song's tempo.
      const tempoMap = options.useSongMode ? input.tempoMap : undefined;
      const { events: tempos, ramps } = smfTempoEvents(input.tempo, tempoMap, DEFAULT_PPQ);
      if (ramps > 0) warnings.push(`${ramps} tempo ramp(s) written as a tempo change on every 16th note (MIDI files have no ramps).`);
      const conductor = buildConductorTrack(tempos, smfTimeSignatures(input.timeSignature, tempoMap, DEFAULT_PPQ));
      const ntrks = 1 + noteTrackChunks.length;

      const header = new ByteWriter();
      header.u16(1).u16(ntrks).u16(DEFAULT_PPQ);
      const headerChunk = writeChunk('MThd', header);

      const out = new ByteWriter();
      out.raw(Array.from(headerChunk.toUint8Array()));
      out.raw(Array.from(conductor.toUint8Array()));
      for (const chunk of noteTrackChunks) out.raw(Array.from(chunk.toUint8Array()));

      return { success: true, bytes: out.toUint8Array(), warnings };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err), warnings };
    }
  }

  exportToBlob(input: SmfExportInput, options: SmfExportOptions): SmfExportResult {
    const result = this.exportToBytes(input, options);
    if (!result.success || !result.bytes) return result;
    return { ...result, blob: new Blob([new Uint8Array(result.bytes)], { type: 'audio/midi' }) };
  }
}

export function exportSmfFile(input: SmfExportInput, options: SmfExportOptions): SmfExportResult {
  return new SmfExporter().exportToBytes(input, options);
}

/** Thin field-pluck so callers don't need to know SmfExportInput's shape (mirrors RBS's hyphonSongFromSavedData). */
export function hyphonSongFromSavedDataForSmf(songData: {
  songStructure: unknown;
  arrangement?: unknown;
  trackStorage: unknown;
  pattern: Pattern;
  tempo: number;
  stepCount?: number;
  timeSignature?: [number, number];
  tempoMap?: unknown;
  trackLengths?: unknown;
}): SmfExportInput {
  const meter = resolveSongMeter(songData);
  return {
    songStructure: songData.songStructure as Array<Record<TrackKey, number | null>>,
    arrangement: normalizeArrangement(songData.arrangement) ?? undefined,
    trackStorage: songData.trackStorage as Record<TrackKey, (PartSequence | PartSequence[] | null)[]>,
    currentPattern: songData.pattern,
    tempo: songData.tempo,
    timeSignature: meter.timeSignature,
    tempoMap: normalizeTempoMap(songData.tempoMap),
    stepCount: meter.stepCount,
    trackLengths: meter.trackLengths,
  };
}
