/**
 * The conductor track of a MIDI file ↔ the song's tempo map (#1828): every Set
 * Tempo and Time Signature event, both ways.
 *
 * A Set Tempo holds until the next one, so a ramp is written as one event per
 * 16th note, each at the tempo that ends its 16th on time. A time signature in
 * a file may come anywhere; Hyphon's meters change on bar lines.
 */

import type { SongTempoMap } from '@/types/song';
import {
  createTempoMap, MAX_BPM, MAX_MAP_EVENTS, MIN_BPM, normalizeTempoMap, STEPS_PER_BEAT,
  type MeterEventInput, type TempoEventInput,
} from '@/arrangement/tempoMap';
import { DEFAULT_TIME_SIGNATURE, stepsPerBar, type TimeSignature } from '@/utils/musicTheory';
import type { ParsedSmf, SmfTempoEvent, SmfTimeSignatureEvent } from './types';

const MICROSECONDS_PER_MINUTE = 60_000_000;
/** What three bytes hold. */
const MAX_MICROSECONDS = 0xffffff;

export const bpmToMicroseconds = (bpm: number): number =>
  Math.min(MAX_MICROSECONDS, Math.round(MICROSECONDS_PER_MINUTE / Math.max(1, bpm)));

/** The roundest BPM that is still written as these microseconds: 127.5, not 127.49989. */
export function microsecondsToBpm(us: number): number {
  const exact = MICROSECONDS_PER_MINUTE / us;
  for (let digits = 0; digits < 7; digits++) {
    const bpm = Number(exact.toFixed(digits));
    if (bpm > 0 && Math.round(MICROSECONDS_PER_MINUTE / bpm) === us) return bpm;
  }
  return exact;
}

export interface SmfConductor {
  /** Tempo the song begins at: a whole number in a file with one tempo, as it always was. */
  tempo: number;
  tempoMap?: SongTempoMap;
  warnings: string[];
}

/** The tempo and meter events after the first of each. `base` is the meter the song gets. */
export function readConductor(parsed: ParsedSmf, base: TimeSignature): SmfConductor {
  const { ppq } = parsed;
  const warnings: string[] = [];
  const bpms = parsed.tempoMap.map((t) => ({ beat: t.tick / ppq, bpm: t.microsecondsPerQuarter > 0 ? microsecondsToBpm(t.microsecondsPerQuarter) : 120 }));
  // The last event on tick 0 is the one that counts.
  const first = Math.max(0, bpms.filter((t) => t.beat === 0).length - 1);
  const later = bpms.slice(first + 1);
  const changes = later.length > 0;
  const outside = bpms.filter((t) => t.bpm < MIN_BPM || t.bpm > MAX_BPM).length;
  if (changes && outside > 0) {
    warnings.push(`${outside} tempo event(s) outside ${MIN_BPM}–${MAX_BPM} BPM were set to the nearest tempo Hyphon plays.`);
  }

  const meter: MeterEventInput[] = [];
  const unplayable = new Set<string>();
  let last = { bar: 0, tick: 0, signature: base };
  let moved = 0;
  parsed.timeSignatures.forEach((ts, i) => {
    // The first one is the song's own, unless the file begins without.
    if (i === 0 && ts.tick === 0) return;
    const signature: TimeSignature = [ts.numerator, ts.denominator];
    if (stepsPerBar(signature) === null) {
      unplayable.add(`${ts.numerator}/${ts.denominator}`);
      return;
    }
    const barTicks = ((stepsPerBar(last.signature) ?? 16) * ppq) / STEPS_PER_BEAT;
    const bars = Math.max(0, (ts.tick - last.tick) / barTicks);
    if (!Number.isInteger(bars)) moved++;
    const bar = last.bar + Math.ceil(bars);
    meter.push({ bar, numerator: signature[0], denominator: signature[1] });
    last = { bar, tick: last.tick + Math.ceil(bars) * barTicks, signature };
  });
  if (unplayable.size > 0) {
    warnings.push(`Time signature(s) ${[...unplayable].join(', ')} can't sit on Hyphon's 16th-note grid — the meter before them goes on.`);
  }
  if (moved > 0) warnings.push(`${moved} time signature change(s) inside a bar begin on the next bar line.`);
  if (Math.max(later.length, meter.length) > MAX_MAP_EVENTS) {
    warnings.push(`Only the first ${MAX_MAP_EVENTS} tempo and time signature changes were kept.`);
  }

  const tempo: TempoEventInput[] = later.map((t) => ({ ...t, curve: 'step' }));
  const tempoMap = normalizeTempoMap({ tempo, meter });
  const start = bpms[first]?.bpm ?? 120;
  return { tempo: changes ? Math.min(MAX_BPM, Math.max(MIN_BPM, start)) : Math.round(start), ...(tempoMap ? { tempoMap } : {}), warnings };
}

/** The song's Set Tempo events. `ramps` counts the ramps written out as steps. */
export function smfTempoEvents(
  tempo: number, tempoMap: SongTempoMap | null | undefined, ppq: number,
): { events: SmfTempoEvent[]; ramps: number } {
  const map = createTempoMap({ tempo, tempoMap });
  const points = normalizeTempoMap(tempoMap)?.tempo ?? [];
  const events: SmfTempoEvent[] = [];
  const write = (tick: number, microsecondsPerQuarter: number) => {
    const event = { tick, microsecondsPerQuarter, bpm: MICROSECONDS_PER_MINUTE / microsecondsPerQuarter };
    // Two events on one tick: the later one is what plays.
    if (events.at(-1)?.tick === tick) events.pop();
    events.push(event);
  };
  write(0, bpmToMicroseconds(tempo));
  let ramps = 0;
  points.forEach((point, i) => {
    const from = Math.round(point.beat * ppq);
    const next = points[i + 1];
    if (point.curve !== 'ramp' || !next || next.bpm === point.bpm) {
      write(from, bpmToMicroseconds(point.bpm));
      return;
    }
    ramps++;
    const to = Math.round(next.beat * ppq);
    const stepTicks = ppq / STEPS_PER_BEAT;
    // Whole microseconds are carried over, so that the ramp as a whole ends on time.
    let owed = 0;
    for (let tick = from; tick < to;) {
      const end = Math.min(to, Math.round((Math.floor(tick / stepTicks) + 1) * stepTicks));
      const beats = (end - tick) / ppq;
      const wanted = (map.beatToSeconds(end / ppq) - map.beatToSeconds(tick / ppq)) * 1e6 + owed;
      const us = Math.min(MAX_MICROSECONDS, Math.max(1, Math.round(wanted / beats)));
      owed = wanted - us * beats;
      write(tick, us);
      tick = end;
    }
  });
  return { events, ramps };
}

/** The song's Time Signature events: its own, and one on every bar line where the meter changes. */
export function smfTimeSignatures(
  timeSignature: TimeSignature = DEFAULT_TIME_SIGNATURE, tempoMap: SongTempoMap | null | undefined, ppq: number,
): SmfTimeSignatureEvent[] {
  const map = createTempoMap({ tempo: 120, timeSignature, tempoMap });
  const changes = normalizeTempoMap(tempoMap)?.meter ?? [];
  return [
    ...(changes[0]?.bar === 0 ? [] : [{ tick: 0, numerator: timeSignature[0], denominator: timeSignature[1] }]),
    ...changes.map(({ bar, numerator, denominator }) => ({
      tick: Math.round((map.barStartStep(bar) / STEPS_PER_BEAT) * ppq), numerator, denominator,
    })),
  ];
}
