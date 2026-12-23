/**
 * What an AI song may leave out and what fills it in, and the note names it may
 * use. Constants only: the importer, the exporter and the co-producer share them.
 */

import type { SynthParams } from '../../../types';
import { NOTE_NAME_REGEX, noteToMidi } from '../../../utils/musicTheory';

/** Time signature applied when a song does not declare one. */
export const DEFAULT_TIME_SIGNATURE: [number, number] = [4, 4];

/** Swing applied when a song does not declare one (50 = straight). */
export const DEFAULT_SWING = 50;

/**
 * Whether the AI song format takes `note`. The pattern is the parser's own
 * (`NOTE_NAME_SOURCE`, which `docs/schemas/ai-song.schema.json` and the
 * co-producer's `edit_pattern` schema carry too), plus the one thing a pattern
 * cannot say — the pitch is MIDI 0..127 — so a name that passes here is a name
 * `noteToMidi` turns into a pitch, never into silence or MIDI 0. Strict about
 * whitespace (the song stores the string as written); the parser alone trims.
 */
export function isValidNote(note: string): boolean {
  return NOTE_NAME_REGEX.test(note) && noteToMidi(note) !== null;
}

/**
 * What the importer fills in for anything a song leaves out. Exported so the
 * inverse (`exportAISong`) can leave out exactly what would be filled back in.
 */

/** Every synth part starts from these; a track's `params` override them. */
export const AI_SONG_DEFAULT_SYNTH: Readonly<SynthParams> = Object.freeze({
  waveform: '303-saw',
  pitch: 0,
  filterCutoff: 3000,
  filterResonance: 8,
  filterMode: 1,
  attack: 0.01,
  decay: 0.3,
  sustain: 0.5,
  release: 0.3,
  length: 0.25,
  volume: 0.9,
  delayTime: 0.3,
  delayFeedback: 0.2,
  delayMix: 0.0
});

/** BASS 2 knobs a song cannot set (`Bass2Params` has them; the AI format does not). */
export const AI_SONG_BASS2_FIXED = Object.freeze({ accent: 0.7, envMod: 0.5 });

/** Voice settings of a sampler bank before the song's `params` apply. */
export const AI_SONG_DEFAULT_SAMPLER_BANK = Object.freeze({
  sampleName: 'empty',
  playbackSpeed: 1.0,
  volume: 1.0,
  filterCutoff: 20000,
  filterResonance: 0,
  drive: 0,
  delaySend: 0
});

/** Drum knobs: the AI format has none, so every imported song gets these. */
export const AI_SONG_DRUM_PARAMS = Object.freeze({
  kick: Object.freeze({ pitch: 60, decay: 0.4, tone: 0.6, volume: 1.0 }),
  snare: Object.freeze({ decay: 0.3, tone: 250, noise: 3000, volume: 0.9 }),
  closedHat: Object.freeze({ pitch: 10000, decay: 0.1, volume: 0.8 }),
  openHat: Object.freeze({ pitch: 8000, decay: 0.4, volume: 0.8 }),
});

/** The note a drum hit is stored with (`true` in a drum array). */
export const AI_SONG_DRUM_NOTES = Object.freeze({
  kick: 'C2', snare: 'D2', closedHat: 'F#2', openHat: 'A#2',
} as const);

/** Velocity / length of a note event that leaves them out. */
export const AI_SONG_DEFAULT_VELOCITY = 0.8;
export const AI_SONG_DEFAULT_LENGTH = 1;
/** `Note.timbre` of an accented / unaccented melodic note. */
export const AI_SONG_ACCENT_TIMBRE = 1.0;
export const AI_SONG_PLAIN_TIMBRE = 0.5;
