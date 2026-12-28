/**
 * Hyphon's mixer, pan, send, distortion and drum level settings → ReBirth's
 * mixer (`MIXR`) and drum instrument knobs.
 *
 * The laws are the engine's, as OpenRB-338 reads them: a mixer level or send
 * knob is a geometric curve (each step is 23/24 of the next, 127 = unity), a
 * drum instrument's level goes with the square of its knob, and 100 is what a
 * new ReBirth song holds, so it stands for Hyphon's unity. The mapping table is
 * in `docs/automation.md`.
 */

import {
  DEFAULT_CLOSED_HAT_PARAMS,
  DEFAULT_KICK_PARAMS,
  DEFAULT_OPEN_HAT_PARAMS,
  DEFAULT_SNARE_PARAMS,
} from '../../constants/instrumentDefaults';
import { normalizeMixer, MIX_GAIN_DB_RANGE } from '../../audio/mixer/model';
import { getDrumKitDefaults } from '../../engines/DrumKitPresets';
import type { TrackKey } from '../../constants/appDefaults';
import type { DrumKitType, SavedSongData } from '../../types';
import type { MixerStrip } from '../../types/song';
import { MIXER_DEFAULTS } from './rebirthFormat';
import { TRAK_TRACK_INDEX } from './types';
import { PART_LABELS } from './exportLabels';

export const DRUM_PARTS = ['kick', 'snare', 'closedHat', 'openHat'] as const;
export type DrumPart = (typeof DRUM_PARTS)[number];

export const isDrumPart = (part: string): part is DrumPart => (DRUM_PARTS as readonly string[]).includes(part);

export interface RbsChannel {
  level: number;
  pan: number;
  delaySend: number;
  dist: 0 | 1;
}

export const NEUTRAL_CHANNEL: Readonly<RbsChannel> = Object.freeze({
  level: MIXER_DEFAULTS.level,
  pan: MIXER_DEFAULTS.pan,
  delaySend: 0,
  dist: 0,
});

/** What a new ReBirth song holds on a drum instrument's level knob. */
export const DRUM_LEVEL_DEFAULT = 100;

/** dB between two neighbouring values of a mixer level or send knob. */
const DB_PER_STEP = -20 * Math.log10(1 - 1 / 24);

const clampByte = (value: number): number => Math.max(0, Math.min(127, Math.round(value)));
const clampPan = (pan: number): number => Math.max(-1, Math.min(1, pan));

/** A fader position as a mixer level knob: 0 dB is 100. */
export function levelByte(gainDb: number): number {
  return gainDb <= MIX_GAIN_DB_RANGE[0] ? 0 : clampByte(MIXER_DEFAULTS.level + gainDb / DB_PER_STEP);
}

/** -1 … 1 as a pan knob, 64 = centre. */
export function panByte(pan: number): number {
  const p = clampPan(pan);
  return clampByte(MIXER_DEFAULTS.pan + p * (p < 0 ? 64 : 63));
}

/** A linear 0 … 1 send as a send knob (127 = unity). */
export function sendByte(send: number): number {
  return send <= 0 ? 0 : clampByte(127 + (20 * Math.log10(Math.min(1, send))) / DB_PER_STEP);
}

/** A drum instrument knob before clamping: `volume` is relative to the kit's own, `gainDb` the fader. */
export function drumLevelValue(volume: number, gainDb: number): number {
  if (gainDb <= MIX_GAIN_DB_RANGE[0] || volume <= 0) return 0;
  return DRUM_LEVEL_DEFAULT * Math.sqrt(volume) * Math.pow(10, gainDb / 40);
}

export const drumLevelByte = (volume: number, gainDb: number): number => clampByte(drumLevelValue(volume, gainDb));

/** The level knob of a drum: its chunk offset, which is also its TRAK controller. */
export function drumLevelController(part: DrumPart, kit: DrumKitType): number {
  if (kit === '909') return { kick: 3, snare: 7, closedHat: 22, openHat: 22 }[part];
  return { kick: 3, snare: 6, closedHat: 28, openHat: 26 }[part];
}

const DRUM_DEFAULTS = {
  kick: DEFAULT_KICK_PARAMS,
  snare: DEFAULT_SNARE_PARAMS,
  closedHat: DEFAULT_CLOSED_HAT_PARAMS,
  openHat: DEFAULT_OPEN_HAT_PARAMS,
} as const;

/** A drum's VOLUME knob relative to the one the kit sets (1 when it is untouched). */
function drumVolume(data: SavedSongData, part: DrumPart, kit: DrumKitType): number {
  const volume = data.params[part]?.volume;
  const preset = getDrumKitDefaults(kit)[part].volume;
  if (volume === undefined || volume === preset || volume === DRUM_DEFAULTS[part].volume || !preset) return 1;
  return volume / preset;
}

export interface RbsMix {
  /** TB-303 #1, TB-303 #2, TR-808, TR-909. */
  channels: RbsChannel[];
  /** Level knobs of the drum machine in use, as chunk offset / value. */
  drumParams: Array<{ offset: number; value: number }>;
  /** Each drum's VOLUME relative to its kit, for the level lanes. */
  drumVolumes: Record<DrumPart, number>;
  warnings: string[];
}

export interface RbsMixContext {
  /** Parts with notes in the file: settings of a silent part are not written. */
  sounding: ReadonlySet<TrackKey>;
  secondTb303: 'synthB' | 'bass2' | null;
  drumKit: DrumKitType;
}

/** The pan, send and distortion switch of one 303 part. */
function synthChannel(data: SavedSongData, part: TrackKey, strip: MixerStrip): RbsChannel {
  const params = part === 'bass2' ? data.params.bass2 : part === 'partB' ? data.params.synthB : data.params.synthA;
  const synth = part === 'bass2' ? undefined : (params as SavedSongData['params']['synthA'] | undefined);
  const is303 = !synth || synth.waveform === '303-saw' || synth.waveform === '303-sqr';
  const distorted = (params?.drive ?? 0) > 0 || (!!synth?.distortionSource && synth.distortionSource !== 'none');
  return {
    level: levelByte(strip.gainDb),
    pan: panByte(strip.pan + (params?.pan ?? 0)),
    delaySend: sendByte(Math.max(strip.delaySend, is303 ? 0 : synth.delayMix)),
    dist: distorted ? 1 : 0,
  };
}

/**
 * A setting ReBirth has once per drum machine: written when every sounding drum
 * agrees on it, else left neutral and named.
 */
function shared(
  values: ReadonlyArray<readonly [DrumPart, number]>,
  neutral: number,
  what: string,
  kit: DrumKitType,
  warnings: string[],
): number {
  if (new Set(values.map(([, value]) => value)).size <= 1) return values[0]?.[1] ?? neutral;
  for (const [part, value] of values) {
    if (value !== neutral) {
      warnings.push(`${PART_LABELS[part]} ${what} is not exported: ReBirth has one ${what} for the whole TR-${kit}.`);
    }
  }
  return neutral;
}

function drumMix(data: SavedSongData, ctx: RbsMixContext, mix: RbsMix): RbsChannel {
  const mixer = normalizeMixer(data.mixer);
  const drums = DRUM_PARTS.filter((part) => ctx.sounding.has(part));
  const written = new Map<number, DrumPart>();
  for (const part of drums) {
    const offset = drumLevelController(part, ctx.drumKit);
    const raw = drumLevelValue(mix.drumVolumes[part], mixer[part].gainDb);
    const value = clampByte(raw);
    const other = written.get(offset);
    if (other !== undefined) {
      if (mix.drumParams.find((p) => p.offset === offset)?.value !== value) {
        mix.warnings.push(`${PART_LABELS[part]} level is not exported: the TR-909 has one level for both hats.`);
      }
      continue;
    }
    written.set(offset, part);
    mix.drumParams.push({ offset, value });
    if (raw > 127.5) {
      mix.warnings.push(`${PART_LABELS[part]} level is louder than ReBirth's knob goes: written at its maximum.`);
    }
  }
  const pans = drums.map((part) => [part, panByte(mixer[part].pan + (data.params[part]?.pan ?? 0))] as const);
  const sends = drums.map((part) => [part, sendByte(mixer[part].delaySend)] as const);
  return {
    level: MIXER_DEFAULTS.level,
    pan: shared(pans, MIXER_DEFAULTS.pan, 'pan', ctx.drumKit, mix.warnings),
    delaySend: shared(sends, 0, 'delay send', ctx.drumKit, mix.warnings),
    dist: 0,
  };
}

/** The mixer and drum level knobs the song's settings ask for. */
export function buildRbsMix(data: SavedSongData, ctx: RbsMixContext): RbsMix {
  const mixer = normalizeMixer(data.mixer);
  const mix: RbsMix = {
    channels: [NEUTRAL_CHANNEL, NEUTRAL_CHANNEL, NEUTRAL_CHANNEL, NEUTRAL_CHANNEL],
    drumParams: [],
    drumVolumes: Object.fromEntries(
      DRUM_PARTS.map((part) => [part, drumVolume(data, part, ctx.drumKit)]),
    ) as Record<DrumPart, number>,
    warnings: [],
  };
  const tb303: Array<TrackKey | null> = [
    'partA',
    ctx.secondTb303 === 'bass2' ? 'bass2' : ctx.secondTb303 === 'synthB' ? 'partB' : null,
  ];
  tb303.forEach((part, channel) => {
    if (part && ctx.sounding.has(part)) mix.channels[channel] = synthChannel(data, part, mixer[part]);
  });
  mix.channels[ctx.drumKit === '909' ? 3 : 2] = drumMix(data, ctx, mix);
  return mix;
}

const FIELD_NAMES = { level: 'mixer level', pan: 'pan', delaySend: 'delay send', dist: 'distortion switch' } as const;

/**
 * Knob events kept from an imported .rbs are written over these settings (in
 * song mode ReBirth plays the events, not the chunks). Names each setting that
 * loses to them.
 */
export function shadowedKnobWarnings(
  mix: RbsMix,
  preserved: ReadonlyArray<{ trackIndex: number; controllerId: number; value: number; absoluteTicks?: number }>,
  drumKit: DrumKitType,
): string[] {
  if (preserved.length === 0) return [];
  const drumTrack = drumKit === '909' ? TRAK_TRACK_INDEX.TR909 : TRAK_TRACK_INDEX.TR808;
  const shadowed = (trackIndex: number, controllerId: number, value: number, neutral: number) =>
    value !== neutral && preserved.some((ev) =>
      ev.trackIndex === trackIndex && ev.controllerId === controllerId && ev.value !== value);
  const warnings: string[] = [];
  const names = ['SYNTH A', 'TB-303 #2', 'TR-808', 'TR-909'];
  mix.channels.forEach((channel, c) => {
    (['level', 'pan', 'delaySend', 'dist'] as const).forEach((field, f) => {
      if (shadowed(TRAK_TRACK_INDEX.MIXER, 6 + 6 * c + f, channel[field], NEUTRAL_CHANNEL[field])) {
        warnings.push(`${names[c]} ${FIELD_NAMES[field]} is not exported: the imported file's own knob settings are written instead.`);
      }
    });
  });
  for (const { offset, value } of mix.drumParams) {
    if (shadowed(drumTrack, offset, value, DRUM_LEVEL_DEFAULT)) {
      warnings.push(`TR-${drumKit} drum levels are not exported: the imported file's own knob settings are written instead.`);
    }
  }
  return warnings;
}
