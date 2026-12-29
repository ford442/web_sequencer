/**
 * Musical time (#1828): where every beat of a song sits in seconds, what the
 * tempo is there, and which bar and beat it is. Pure; no Web Audio, no stores.
 *
 * A song has a base tempo and time signature (`SavedSongData.tempo`,
 * `.timeSignature`), and may have tempo and meter events
 * (`SavedSongData.tempoMap`) that change them along the arrangement. The base
 * holds until the first event. Beats are quarter notes from song step 0; a
 * step is a 16th, so `beat = step / 4`.
 *
 * An event's `curve` says how the tempo gets to the *next* event, like the
 * segment after an automation point: `step` holds `bpm` until there, `ramp`
 * moves the BPM in a straight line over beats. The last event holds. Seconds
 * over a ramp are the integral of `60 / bpm(beat)`, a logarithm, so both
 * directions are closed forms and nothing is accumulated step by step.
 */

import type { MeterEvent, SongTempoMap, TempoCurve, TempoEvent } from '@/types/song';
import { stepsPerBar, stepsPerBeat, type TimeSignature } from '@/utils/musicTheory';

export const STEPS_PER_BEAT = 4;
/** Every tempo in a song is inside the clock's own range. */
export const MIN_BPM = 30;
export const MAX_BPM = 300;
/** Bounds on what a file or a peer can put in the map. */
export const MAX_MAP_EVENTS = 4096;
const MAX_BEAT = 1_000_000;
const MAX_BAR = 100_000;
/** Events sit on a millionth of a beat, far finer than any MIDI tick: two of them are one place or clearly apart. */
const BEAT_GRID = 1_000_000;

export type TempoEventInput = Omit<TempoEvent, 'id'> & { id?: string };
export type MeterEventInput = Omit<MeterEvent, 'id'> & { id?: string };

/** Bar and beat of a position. Bars and beats count from 0; the UI adds one. */
export interface BarBeat {
    bar: number;
    /** Felt beat inside the bar (a dotted quarter in compound meters). */
    beat: number;
    /** Way through the felt beat, 0 up to 1. */
    phase: number;
    /** Way through the bar in quarter notes. */
    offset: number;
    /** Quarter note the bar begins on. */
    barStart: number;
    timeSignature: TimeSignature;
}

/** The 16th-note grid of the bar a step is in. */
export interface BarGrid {
    bar: number;
    /** Step the bar begins on. */
    startStep: number;
    stepsPerBar: number;
    stepsPerBeat: number;
    timeSignature: TimeSignature;
}

export interface TempoMap {
    /** Tempo before the first event: the whole song's, when it has none. */
    readonly baseBpm: number;
    /** False: every tempo is `baseBpm`, and timing keeps its constant-tempo path. */
    readonly hasTempoEvents: boolean;
    readonly hasMeterEvents: boolean;
    beatToSeconds: (beat: number) => number;
    secondsToBeat: (seconds: number) => number;
    bpmAt: (beat: number) => number;
    barBeatAt: (beat: number) => BarBeat;
    /** The grid of the bar that holds `step`. */
    gridAt: (step: number) => BarGrid;
    /** First step of a bar. */
    barStartStep: (bar: number) => number;
}

interface TempoSegment {
    beat: number;
    seconds: number;
    bpm: number;
    /** BPM per beat; 0 holds. */
    slope: number;
}

interface MeterSegment {
    bar: number;
    step: number;
    timeSignature: TimeSignature;
    stepsPerBar: number;
    stepsPerBeat: number;
}

export const clampBpm = (bpm: number): number => Math.min(MAX_BPM, Math.max(MIN_BPM, bpm));

/** Last item whose `key` is at or before `value`; the first one before all of them. */
function segmentAt<T>(items: readonly T[], value: number, key: (item: T) => number): T {
    let lo = 0;
    let hi = items.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (key(items[mid]) <= value) lo = mid;
        else hi = mid - 1;
    }
    return items[lo];
}

/** Seconds that `beats` take from the start of a segment. */
function segmentSeconds(segment: TempoSegment, beats: number): number {
    const straight = (beats * 60) / segment.bpm;
    const x = (segment.slope * beats) / segment.bpm;
    return x === 0 ? straight : (straight * Math.log1p(x)) / x;
}

/** Beats that pass in `seconds` from the start of a segment. */
function segmentBeats(segment: TempoSegment, seconds: number): number {
    const straight = (seconds * segment.bpm) / 60;
    const y = (segment.slope * seconds) / 60;
    return y === 0 ? straight : (straight * Math.expm1(y)) / y;
}

function tempoSegments(baseBpm: number, events: readonly TempoEventInput[]): TempoSegment[] {
    const segments: TempoSegment[] = [{ beat: 0, seconds: 0, bpm: baseBpm, slope: 0 }];
    events.forEach((event, i) => {
        const next = events[i + 1];
        const slope = event.curve === 'ramp' && next ? (next.bpm - event.bpm) / (next.beat - event.beat) : 0;
        const last = segments[segments.length - 1];
        const seconds = last.seconds + segmentSeconds(last, event.beat - last.beat);
        const segment = { beat: event.beat, seconds, bpm: event.bpm, slope };
        if (event.beat === 0) segments[0] = segment;
        else segments.push(segment);
    });
    return segments;
}

function meterSegment(bar: number, step: number, timeSignature: TimeSignature): MeterSegment {
    return {
        bar, step, timeSignature,
        stepsPerBar: stepsPerBar(timeSignature) ?? 16,
        stepsPerBeat: stepsPerBeat(timeSignature),
    };
}

function meterSegments(base: TimeSignature, events: readonly MeterEventInput[]): MeterSegment[] {
    const segments = [meterSegment(0, 0, base)];
    for (const event of events) {
        const last = segments[segments.length - 1];
        const segment = meterSegment(
            event.bar, last.step + (event.bar - last.bar) * last.stepsPerBar, [event.numerator, event.denominator],
        );
        if (event.bar === 0) segments[0] = segment;
        else segments.push(segment);
    }
    return segments;
}

const finite = (value: unknown, min: number, max: number): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;

function idOf(raw: { id?: unknown }, fallback: string, used: Set<string>): string {
    let id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : fallback;
    while (used.has(id)) id += '+';
    used.add(id);
    return id;
}

/** Order by position; ids break a tie, so every peer keeps the same one of two events in one place. */
function sortedUnique<T extends { id: string }>(events: T[], position: (event: T) => number): T[] {
    events.sort((a, b) => position(a) - position(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return events.filter((event, i) => i === events.length - 1 || position(events[i + 1]) !== position(event));
}

function normalizeTempoEvents(raw: unknown): TempoEvent[] {
    if (!Array.isArray(raw)) return [];
    const used = new Set<string>();
    const out: TempoEvent[] = [];
    for (const item of raw.slice(0, MAX_MAP_EVENTS) as Partial<TempoEvent>[]) {
        const beat = finite(item?.beat, 0, MAX_BEAT);
        const bpm = finite(item?.bpm, Number.MIN_VALUE, Number.MAX_VALUE);
        if (beat === null || bpm === null) continue;
        const at = Math.round(beat * BEAT_GRID) / BEAT_GRID;
        const curve: TempoCurve = item.curve === 'ramp' ? 'ramp' : 'step';
        out.push({ id: idOf(item, `tempo@${at}`, used), beat: at, bpm: clampBpm(bpm), curve });
    }
    return sortedUnique(out, (event) => event.beat);
}

function normalizeMeterEvents(raw: unknown): MeterEvent[] {
    if (!Array.isArray(raw)) return [];
    const used = new Set<string>();
    const out: MeterEvent[] = [];
    for (const item of raw.slice(0, MAX_MAP_EVENTS) as Partial<MeterEvent>[]) {
        const bar = finite(item?.bar, 0, MAX_BAR);
        if (bar === null || !Number.isInteger(bar)) continue;
        const { numerator, denominator } = item;
        if (typeof numerator !== 'number' || typeof denominator !== 'number') continue;
        // Bars sit on the 16th grid, as the song's own time signature does.
        if (stepsPerBar([numerator, denominator]) === null) continue;
        out.push({ id: idOf(item, `meter@${bar}`, used), bar, numerator, denominator });
    }
    return sortedUnique(out, (event) => event.bar);
}

/**
 * A stored or received map made valid: sorted, one event per place, every tempo
 * in range. Undefined when there is nothing in it, which is how a song without
 * events is saved.
 */
export function normalizeTempoMap(raw: unknown): SongTempoMap | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const tempo = normalizeTempoEvents((raw as Partial<SongTempoMap>).tempo);
    const meter = normalizeMeterEvents((raw as Partial<SongTempoMap>).meter);
    return tempo.length > 0 || meter.length > 0 ? { tempo, meter } : undefined;
}

export interface TempoMapSource {
    tempo: number;
    timeSignature?: TimeSignature;
    tempoMap?: { tempo?: readonly TempoEventInput[]; meter?: readonly MeterEventInput[] } | null;
}

/** The song's musical time. Events may come in any order; invalid ones are dropped. */
export function createTempoMap({ tempo, timeSignature = [4, 4], tempoMap }: TempoMapSource): TempoMap {
    const events = normalizeTempoMap(tempoMap);
    const tempos = tempoSegments(tempo, events?.tempo ?? []);
    const meters = meterSegments(timeSignature, events?.meter ?? []);

    const gridAt = (step: number): BarGrid => {
        const m = segmentAt(meters, step, (s) => s.step);
        const bars = Math.floor((step - m.step) / m.stepsPerBar);
        return {
            bar: m.bar + bars,
            startStep: m.step + bars * m.stepsPerBar,
            stepsPerBar: m.stepsPerBar,
            stepsPerBeat: m.stepsPerBeat,
            timeSignature: m.timeSignature,
        };
    };
    return {
        baseBpm: tempo,
        hasTempoEvents: (events?.tempo.length ?? 0) > 0,
        hasMeterEvents: (events?.meter.length ?? 0) > 0,
        beatToSeconds(beat) {
            const segment = segmentAt(tempos, beat, (s) => s.beat);
            // Before the song (a pre-roll) its first tempo holds.
            if (beat < segment.beat) return ((beat - segment.beat) * 60) / segment.bpm;
            return segment.seconds + segmentSeconds(segment, beat - segment.beat);
        },
        secondsToBeat(seconds) {
            const segment = segmentAt(tempos, seconds, (s) => s.seconds);
            if (seconds < segment.seconds) return ((seconds - segment.seconds) * segment.bpm) / 60;
            return segment.beat + segmentBeats(segment, seconds - segment.seconds);
        },
        bpmAt(beat) {
            const segment = segmentAt(tempos, beat, (s) => s.beat);
            return beat <= segment.beat ? segment.bpm : segment.bpm + segment.slope * (beat - segment.beat);
        },
        barBeatAt(beat) {
            const step = beat * STEPS_PER_BEAT;
            const grid = gridAt(step);
            const inBar = step - grid.startStep;
            const felt = inBar / grid.stepsPerBeat;
            return {
                bar: grid.bar,
                beat: Math.floor(felt),
                phase: felt - Math.floor(felt),
                offset: inBar / STEPS_PER_BEAT,
                barStart: grid.startStep / STEPS_PER_BEAT,
                timeSignature: grid.timeSignature,
            };
        },
        gridAt,
        barStartStep(bar) {
            const m = segmentAt(meters, bar, (s) => s.bar);
            return m.step + (bar - m.bar) * m.stepsPerBar;
        },
    };
}

/** `createTempoMap`, kept until one of the three values it is made from is replaced. */
export function memoTempoMap(): (tempo: number, timeSignature: TimeSignature, tempoMap: SongTempoMap | null | undefined) => TempoMap {
    let last: { tempo: number; timeSignature: TimeSignature; tempoMap: SongTempoMap | null | undefined; map: TempoMap } | null = null;
    return (tempo, timeSignature, tempoMap) => {
        if (last?.tempo !== tempo || last.timeSignature !== timeSignature || last.tempoMap !== tempoMap) {
            last = { tempo, timeSignature, tempoMap, map: createTempoMap({ tempo, timeSignature, tempoMap }) };
        }
        return last.map;
    };
}
