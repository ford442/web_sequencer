/** What `exportAISong` loses at song level: features the AI format has no place for. */

import type { SavedSongData } from '../../types';
import { MIX_TRACK_KEYS, isNeutralStrip } from '../../audio/mixer/model';
import { AI_SONG_DRUM_PARAMS } from './convert/defaults';

const DRUMS = ['kick', 'snare', 'closedHat', 'openHat'] as const;

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Losses that do not depend on the tracks. */
export function songLevelLosses(song: SavedSongData, lose: (where: string, message: string) => void): void {
  const { mixer } = song;
  if (mixer && MIX_TRACK_KEYS.some((key) => !isNeutralStrip(mixer[key]) || mixer[key].mute || mixer[key].solo)) {
    lose('mixer', 'mixer strips (fader, pan, EQ, sends, mute, solo) are not in the AI format');
  }
  if (song.noteFx && Object.keys(song.noteFx).length > 0) lose('noteFx', 'note FX chains (arp / ratchet / chord / euclid / humanize) are not in the AI format');
  if (song.trackLengths && Object.keys(song.trackLengths).length > 0) lose('trackLengths', 'per-track loop lengths (polyrhythm) are not in the AI format');
  if (song.tempoMap) lose('tempoMap', 'tempo and time signature changes are not in the AI format: it has one of each');
  for (const drum of DRUMS) {
    const params = song.params[drum];
    if (params && !deepEqual(params, AI_SONG_DRUM_PARAMS[drum])) {
      lose(`params.${drum}`, 'drum knobs are not in the AI format (get_song reports them as knobs)');
    }
  }
  if (song.pcfFilter?.enabled) lose('pcfFilter', 'the .rbs PCF filter is not in the AI format');
  if (song.wam2?.plugins?.length) lose('wam2', 'WAM2 plugin slots are not in the AI format');
  if (song.rbsTrakEvents?.length) lose('rbsTrakEvents', '.rbs TRAK events are not in the AI format');
}
