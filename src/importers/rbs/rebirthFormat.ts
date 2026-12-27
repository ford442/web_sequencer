/**
 * Constants of the real RBS 4.x file, shared by the writer and the reader.
 *
 * Sources: Propellerhead's RBSFormat42.txt, with the corrections the OpenRB-338
 * project read out of Rebirth.exe (its `docs/song_load.md`): a set bit 4 in a
 * 303 step means *rest*, TRAK positions are 32nd notes, PCF ids are 1..4 and
 * `USRI` is 712 bytes.
 */

/** `HEAD` bytes 0..8: the `[T[T` magic and version 4.2 (major, minor, revision). */
export const HEAD_MAGIC = [0x5b, 0x54, 0x5b, 0x54, 0xbc] as const;
export const HEAD_VERSION = [4, 2, 0, 0] as const;
export const HEAD_SIZE = 256;
/** RBSFormat42.txt sets this; ReBirth writes it on every save and never checks it. */
export const HEAD_COPYRIGHT = '(c)1997 Propellerhead Software, all rights reserved';
/** Where `HEAD` holds the copyright string. */
export const HEAD_COPYRIGHT_OFFSET = 9;

export const GLOB_SIZE = 512;
export const GLOB_MOD_NAME = { offset: 15, value: 'Standard ReBirth' } as const;
export const GLOB_MOD_FTP = { offset: 80, value: 'ftp.propellerheads.se' } as const;
export const GLOB_MOD_WWW = { offset: 281, value: 'www.propellerheads.se' } as const;
export const GLOB_VINTAGE_OFFSET = 482;

export const USRI_SIZE = 712;
/** Longest window title, without the terminating zero. */
export const USRI_TITLE_MAX = 40;

/**
 * ReBirth's own new-song values, by controller number, which for every device
 * except the mixer is also the chunk byte offset.
 */
export const TB303_DEFAULTS = [1, 0, 64, 20, 90, 20, 100, 64, 0] as const;
export const TR808_DEFAULTS = [
  1, 0, 40,
  100, 64, 64,
  100, 64, 64,
  100, 64, 0, 100, 64, 0, 100, 64, 0,
  100, 0, 100, 0, 100,
  100, 0, 100,
  100, 100, 100,
] as const;
export const TR909_DEFAULTS = [
  1, 0, 32,
  100, 64, 64, 127,
  100, 64, 64, 64,
  100, 64, 127, 100, 64, 127, 100, 64, 127,
  100, 100, 100, 32, 127,
  100, 64, 100, 64, 64,
] as const;
export const DELAY_DEFAULTS = [1, 3, 1, 80, 64] as const;
export const DIST_DEFAULTS = [1, 70, 0] as const;
export const PCF_DEFAULTS = [1, 70, 64, 40, 24, 90, 1] as const;
export const COMP_DEFAULTS = [1, 70, 64] as const;
export const MIXER_DEFAULTS = { master: 100, level: 100, pan: 64 } as const;

/** MIDI note of ReBirth's pitch origin (tone 0, no transpose, TUNE centred): C2, 65.4 Hz. */
export const TB303_ORIGIN_MIDI = 36;
/** Lowest and highest note a step can hold with TUNE centred (transpose down … tone 12 up). */
export const TB303_STEP_MIN_MIDI = TB303_ORIGIN_MIDI - 12;
export const TB303_STEP_MAX_MIDI = TB303_ORIGIN_MIDI + 24;

/** ReBirth's TUNE knob is quantised to semitones: this table, indexed by `value >> 2`. */
const TUNE_SEMITONES = [
  -12, -12, -11, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7,
  8, 9, 10, 11, 12, 12,
];

/** Semitones the TUNE knob transposes a 303 by. */
export function tuneToSemitones(tune: number): number {
  return TUNE_SEMITONES[Math.max(0, Math.min(127, Math.round(tune))) >> 2];
}

/** The TUNE knob value for a whole-semitone transpose in -12..12. */
export function semitonesToTune(semitones: number): number {
  if (semitones === 0) return 64;
  if (semitones >= 12) return 127;
  if (semitones <= -12) return 0;
  return TUNE_SEMITONES.indexOf(semitones) * 4;
}
