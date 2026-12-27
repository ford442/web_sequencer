/**
 * MIDI note output routing (#1798): where each of the eight tracks goes, and
 * how. Pure data: defaults and validation. The live state is `midiOutStore`.
 *
 * Routing is about the machine in front of you, so it is kept in local storage
 * with ports identified by name. A song carries only a hint (channel, drum
 * note), which the local settings override.
 */

import { TRACK_KEYS } from '../../constants';
import type { AutomationTarget, TrackKey } from '../../types';

export type MidiDestination = 'internal' | 'midi' | 'both';

export interface CcMapping {
  /** Knob / automation parameter id of the track (lane spelling). */
  param: string;
  /** Controller number 0–119. */
  cc: number;
}

export interface TrackRoute {
  destination: MidiDestination;
  /** Port key (the port's name; `name #2` for a second port of that name). */
  port: string | null;
  /** 1–16. */
  channel: number;
  /** Drum tracks: the note this sound plays. */
  note: number;
  /** Synth tracks: velocities above this are accents, sent as 127. */
  accentThreshold: number;
  ccs: CcMapping[];
}

export type MidiRoutes = Record<TrackKey, TrackRoute>;
export type MidiRouteOverrides = Partial<Record<TrackKey, Partial<TrackRoute>>>;

/** The optional per-song hint (`SavedSongData.midiOutHints`). */
export type SongMidiOutHints = Partial<Record<TrackKey, { channel?: number; note?: number }>>;

export const DRUM_TRACKS: readonly TrackKey[] = ['kick', 'snare', 'closedHat', 'openHat'];
export const SYNTH_TRACKS: readonly TrackKey[] = ['partA', 'partB', 'bass2'];

/** Longest port delay the UI takes. */
export const MAX_PORT_DELAY_MS = 500;
/** The built-in 303 voices accent above this velocity. */
export const DEFAULT_ACCENT_THRESHOLD = 100;

/** The knob / automation target of each track. */
export const TRACK_CC_TARGET: Record<TrackKey, AutomationTarget> = {
  partA: 'synthA',
  partB: 'synthB',
  bass2: 'bass2',
  kick: 'kick',
  snare: 'snare',
  closedHat: 'closedHat',
  openHat: 'openHat',
  sampler: 'sampler',
};

const SYNTH_CC_PARAMS = [
  'filterCutoff', 'filterResonance', 'envMod', 'decay', 'drive', 'attack', 'sustain', 'release', 'volume',
  'pitch', 'macroHarmonics', 'macroTimbre', 'macroMorph', 'macroDecay', 'macroLpgColour',
];

/** The parameters of each track a CC can follow (its knobs and lanes). */
export const CC_PARAMS: Record<TrackKey, readonly string[]> = {
  partA: SYNTH_CC_PARAMS,
  partB: SYNTH_CC_PARAMS,
  bass2: ['filterCutoff', 'filterResonance', 'envMod', 'decay', 'accent', 'drive', 'volume', 'pitch'],
  kick: ['pitch', 'decay', 'tone', 'volume'],
  snare: ['tone', 'noise', 'decay', 'volume'],
  closedHat: ['pitch', 'decay', 'volume'],
  openHat: ['pitch', 'decay', 'volume'],
  sampler: ['filterCutoff', 'filterResonance', 'drive', 'delaySend', 'playbackSpeed', 'volume'],
};

/** BASS 2's knobs are `cutoff` / `resonance`, its lanes `filterCutoff` / `filterResonance`. */
const BASS2_ALIASES: Record<string, string> = { cutoff: 'filterCutoff', resonance: 'filterResonance' };
const BASS2_KNOBS: Record<string, string> = { filterCutoff: 'cutoff', filterResonance: 'resonance' };

export function canonicalCcParam(track: TrackKey, param: string): string {
  return (track === 'bass2' && BASS2_ALIASES[param]) || param;
}

/** A second name a lane of this parameter may carry (REC AUTO records knob ids). */
export function laneAlias(track: TrackKey, param: string): string | undefined {
  return track === 'bass2' ? BASS2_KNOBS[param] : undefined;
}

export function trackOfCcTarget(target: AutomationTarget): TrackKey | undefined {
  return TRACK_KEYS.find((track) => TRACK_CC_TARGET[track] === target);
}

/** General MIDI drum notes; channel 10 for drums, 1–4 for the pitched tracks. */
const DEFAULTS: Record<TrackKey, { channel: number; note: number }> = {
  partA: { channel: 1, note: 60 },
  partB: { channel: 2, note: 60 },
  bass2: { channel: 3, note: 36 },
  kick: { channel: 10, note: 36 },
  snare: { channel: 10, note: 38 },
  closedHat: { channel: 10, note: 42 },
  openHat: { channel: 10, note: 46 },
  sampler: { channel: 4, note: 60 },
};

export function defaultRoute(track: TrackKey): TrackRoute {
  return {
    destination: 'internal',
    port: null,
    ...DEFAULTS[track],
    accentThreshold: DEFAULT_ACCENT_THRESHOLD,
    ccs: [],
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const intIn = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined;

function sanitizeCcs(value: unknown): CcMapping[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: CcMapping[] = [];
  for (const item of value) {
    if (!isObject(item) || typeof item.param !== 'string' || !item.param) continue;
    // 120–127 are channel mode messages (All Sound Off, All Notes Off, …).
    const cc = intIn(item.cc, 0, 119);
    if (cc === undefined || out.some((m) => m.param === item.param)) continue;
    out.push({ param: item.param, cc });
  }
  return out;
}

/** One stored override, keeping only the fields that are valid. */
export function sanitizeOverride(value: unknown): Partial<TrackRoute> {
  if (!isObject(value)) return {};
  const out: Partial<TrackRoute> = {};
  const { destination, port } = value;
  if (destination === 'internal' || destination === 'midi' || destination === 'both') out.destination = destination;
  if (port === null || typeof port === 'string') out.port = port;
  const channel = intIn(value.channel, 1, 16);
  if (channel !== undefined) out.channel = channel;
  const note = intIn(value.note, 0, 127);
  if (note !== undefined) out.note = note;
  const accent = intIn(value.accentThreshold, 0, 127);
  if (accent !== undefined) out.accentThreshold = accent;
  const ccs = sanitizeCcs(value.ccs);
  if (ccs) out.ccs = ccs;
  return out;
}

export function sanitizeOverrides(value: unknown): MidiRouteOverrides {
  const out: MidiRouteOverrides = {};
  if (!isObject(value)) return out;
  for (const track of TRACK_KEYS) {
    const clean = sanitizeOverride(value[track]);
    if (Object.keys(clean).length > 0) out[track] = clean;
  }
  return out;
}

/** A song is untrusted input: only the two hint fields, in range. */
export function sanitizeHints(value: unknown): SongMidiOutHints {
  const out: SongMidiOutHints = {};
  if (!isObject(value)) return out;
  for (const track of TRACK_KEYS) {
    const { channel, note } = sanitizeOverride(value[track]);
    if (channel !== undefined || note !== undefined) {
      out[track] = { ...(channel !== undefined && { channel }), ...(note !== undefined && { note }) };
    }
  }
  return out;
}

export function sanitizeDelays(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isObject(value)) return out;
  for (const [port, ms] of Object.entries(value)) {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) out[port] = Math.min(MAX_PORT_DELAY_MS, ms);
  }
  return out;
}

/** Defaults, under the song's hint, under this machine's settings. */
export function resolveRoutes(overrides: MidiRouteOverrides, hints: SongMidiOutHints): MidiRoutes {
  return Object.fromEntries(
    TRACK_KEYS.map((track) => [track, { ...defaultRoute(track), ...hints[track], ...overrides[track] }]),
  ) as MidiRoutes;
}

/** What a save writes: the channels and drum notes that are not the defaults. */
export function hintsForSong(routes: MidiRoutes): SongMidiOutHints | undefined {
  const out: SongMidiOutHints = {};
  for (const track of TRACK_KEYS) {
    const def = DEFAULTS[track];
    const hint: { channel?: number; note?: number } = {};
    if (routes[track].channel !== def.channel) hint.channel = routes[track].channel;
    if (DRUM_TRACKS.includes(track) && routes[track].note !== def.note) hint.note = routes[track].note;
    if (Object.keys(hint).length > 0) out[track] = hint;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Ports by key: the name, numbered when two ports share it. */
export function keyPorts(ports: readonly { id: string; name: string }[]): { id: string; key: string; name: string }[] {
  const seen = new Map<string, number>();
  return ports.map(({ id, name }) => {
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    const key = n === 1 ? name : `${name} #${n}`;
    return { id, key, name: key };
  });
}
