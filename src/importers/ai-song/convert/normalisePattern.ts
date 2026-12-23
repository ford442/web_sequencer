/** AI tracks → a Hyphon `Pattern`: note names checked, defaults filled in, drums and banks expanded. */

import type { Note, PartSequence, Pattern } from '../../../types';
import type { AISamplerBankData, AISongTrackName, AISongTracks, AITrackData } from '../types';
import type { ConversionLog } from './conversionLog';
import {
  AI_SONG_ACCENT_TIMBRE, AI_SONG_DEFAULT_LENGTH, AI_SONG_DEFAULT_VELOCITY, AI_SONG_DRUM_NOTES,
  AI_SONG_PLAIN_TIMBRE, isValidNote,
} from './defaults';

/**
 * Convert AI tracks to Hyphon Pattern
 *
 * @param label - Prefix for warning paths (`patterns.B.` in a v1.1 song)
 */
export function convertPattern(log: ConversionLog, tracks: AISongTracks, numSteps: number, label = ''): Pattern {
  const path = (track: AISongTrackName) => `${label}tracks.${track}`;
  warnIgnoredFeatures(log, tracks, path);

  // Convert synth tracks
  const partA = tracks.synthA
    ? convertAITrack(log, tracks.synthA, numSteps, `${label}synthA`, path('synthA'))
    : { steps: Array(numSteps).fill(null) };

  const partB = tracks.synthB
    ? convertAITrack(log, tracks.synthB, numSteps, `${label}synthB`, path('synthB'))
    : { steps: Array(numSteps).fill(null) };

  const bass2 = tracks.bass2
    ? convertAITrack(log, tracks.bass2, numSteps, `${label}bass2`, path('bass2'))
    : { steps: Array(numSteps).fill(null) };

  // Convert drum tracks
  const kick = convertDrumPattern(tracks.kick, numSteps, AI_SONG_DRUM_NOTES.kick);
  const snare = convertDrumPattern(tracks.snare, numSteps, AI_SONG_DRUM_NOTES.snare);
  const closedHat = convertDrumPattern(tracks.closedHat, numSteps, AI_SONG_DRUM_NOTES.closedHat);
  const openHat = convertDrumPattern(tracks.openHat, numSteps, AI_SONG_DRUM_NOTES.openHat);

  // Convert sampler to PartSequence[] for Pattern
  const sampler = convertSamplerToSequences(log, tracks.sampler, numSteps, path('sampler'));

  return { partA, partB, bass2, kick, snare, closedHat, openHat, sampler };
}

/**
 * `harmonizer` and `phonemePainter` pass validation but nothing attaches
 * them to the song, so an enabled one would never be heard. A disabled one
 * asks for nothing.
 */
function warnIgnoredFeatures(log: ConversionLog, tracks: AISongTracks, path: (track: AISongTrackName) => string): void {
  for (const track of ['synthA', 'synthB', 'bass2'] as const) {
    if (tracks[track]?.harmonizer?.enabled) {
      const field = `${path(track)}.harmonizer`;
      log.warn(field, `${field} is ignored: the importer does not attach harmonizer settings to the song.`);
    }
  }
  tracks.sampler?.forEach((bank, i) => {
    if (bank.phonemePainter?.enabled) {
      const field = `${path('sampler')}[${i}].phonemePainter`;
      log.warn(field, `${field} is ignored: the importer does not attach phoneme painter settings to the song.`);
    }
  });
}

/**
 * Convert AI track data to PartSequence
 */
function convertAITrack(log: ConversionLog, trackData: AITrackData, numSteps: number, trackName: string, path: string): PartSequence {
  const steps: (Note | null)[] = Array<Note | null>(numSteps).fill(null);

  for (const [i, event] of trackData.notes.entries()) {
    if (event.step < 0 || event.step >= numSteps) {
      log.warn(`${path}.notes[${i}].step`, `Note step ${event.step} out of range in ${trackName}`);
      continue;
    }

    if (!isValidNote(event.note)) {
      log.warn(`${path}.notes[${i}].note`, `Invalid note "${event.note}" in ${trackName}`);
      continue;
    }

    steps[event.step] = {
      note: event.note,
      velocity: event.velocity ?? AI_SONG_DEFAULT_VELOCITY,
      length: event.length ?? AI_SONG_DEFAULT_LENGTH,
      slide: event.slide,
      timbre: event.accent ? AI_SONG_ACCENT_TIMBRE : AI_SONG_PLAIN_TIMBRE
    };
  }

  return { steps };
}

/**
 * Convert boolean drum pattern to PartSequence
 */
function convertDrumPattern(pattern: boolean[] | undefined, numSteps: number, defaultNote: string): PartSequence {
  const steps: (Note | null)[] = Array<Note | null>(numSteps).fill(null);

  if (!pattern) {
    return { steps };
  }

  // Extend 16-step patterns to 32 by duplicating
  const extendedPattern = pattern.length === 16 && numSteps === 32
    ? [...pattern, ...pattern]
    : pattern;

  for (let i = 0; i < extendedPattern.length && i < numSteps; i++) {
    if (extendedPattern[i]) {
      steps[i] = {
        note: defaultNote,
        velocity: 1.0,
        length: 1,
        timbre: 0.5
      };
    }
  }

  return { steps };
}

/**
 * Convert sampler bank data to PartSequence[] for Pattern
 */
function convertSamplerToSequences(log: ConversionLog, banks: AISamplerBankData[] | undefined, numSteps: number, path = 'tracks.sampler'): PartSequence[] {
  // Create 8 sampler sequences (one per bank)
  const sequences: PartSequence[] = Array(8).fill(null).map(() => ({
    steps: Array(numSteps).fill(null) as (Note | null)[]
  }));

  if (!banks) {
    return sequences;
  }

  for (const [i, bank] of banks.entries()) {
    if (bank.bankIndex < 0 || bank.bankIndex > 7) {
      log.warn(`${path}[${i}].bankIndex`, `Sampler bank index ${bank.bankIndex} out of range`);
      continue;
    }

    // Convert steps
    const steps: (Note | null)[] = Array<Note | null>(numSteps).fill(null);
    for (const event of bank.steps) {
      if (event.step >= 0 && event.step < numSteps) {
        steps[event.step] = {
          note: event.note,
          velocity: event.velocity ?? AI_SONG_DEFAULT_VELOCITY,
          length: event.length ?? AI_SONG_DEFAULT_LENGTH
        };
      }
    }

    sequences[bank.bankIndex] = { steps };
  }

  return sequences;
}

/**
 * Count total notes in AI song
 */
export function countNotes(tracks: AISongTracks): number {
  let count = 0;
  if (tracks.synthA) count += tracks.synthA.notes.length;
  if (tracks.synthB) count += tracks.synthB.notes.length;
  if (tracks.bass2) count += tracks.bass2.notes.length;
  if (tracks.sampler) {
    for (const bank of tracks.sampler) {
      count += bank.steps.length;
    }
  }
  return count;
}
