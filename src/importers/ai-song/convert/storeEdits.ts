/**
 * A valid AI song → everything it puts in the stores, as data.
 *
 * `song` is the `SavedSongData` the app already loads, saves and diffs, so the
 * import modal, the agent API and the co-producer (whose edits in
 * `agent/coproducer/songEdits.ts` are `SavedSongData → SavedSongData`) apply it
 * the same way. Nothing here reads or writes a store, the network or the audio
 * engine; lane ids come from the caller.
 */

import type { Pattern, SavedSongData } from '../../../types';
import type { SongMeasure } from '../../../types/songMode';
import { createEmptyTrackStorage, deriveActiveTrackSlotsFromStructure } from '../../../utils/trackStorageUtils';
import { tilePatternAutomation } from '../automation';
import { withAILocks } from '../locks';
import { songModulationOf } from '../modulation';
import { AI_TRACK_TO_TRACK_KEY, hasSongBlock, resolveSongBlock, type ResolvedAISongBlock } from '../songBlock';
import { ttsPhrasesFor } from '../ttsPhrases';
import { AI_SONG_TRACK_NAMES, type AIImportReport, type AISongData, type AISongTrackName, type AISongTracks } from '../types';
import type { ConversionLog } from './conversionLog';
import { buildAutomationLanes, buildTiledLanes, warnUnplayedLanes } from './convertAutomation';
import { buildTrackParamStorage, collectSamplerBanks, convertParams } from './convertParams';
import { DEFAULT_SWING, DEFAULT_TIME_SIGNATURE } from './defaults';
import { convertPattern, countNotes } from './normalisePattern';

export interface AISongStoreEdits {
  song: SavedSongData;
  report: AIImportReport;
}

export interface StoreEditsContext {
  /** Collects the warnings and mapped params the report carries. */
  log: ConversionLog;
  newLaneId: () => string;
}

/** Convert a song that passed `validateAISongData`. */
export function aiSongToStoreEdits(aiSong: AISongData, context: StoreEditsContext): AISongStoreEdits {
  if (hasSongBlock(aiSong)) return convertSongBlock(aiSong, resolveSongBlock(aiSong), context);
  const { log, newLaneId } = context;

  // v1.0: one pattern, written exactly as before the song block existed.
  const tracks = aiSong.tracks ?? {};

  // Convert pattern
  const pattern = convertPattern(log, tracks, 32);

  // Convert params
  const params = convertParams(log, tracks);

  // Convert automation lanes into the unified store format
  const automationLanes = buildAutomationLanes(log, newLaneId, aiSong);
  warnUnplayedLanes(log, aiSong);

  // Build SavedSongData
  const song: SavedSongData = {
    version: 1,
    pattern,
    params,
    trackStorage: generateTrackStorage(pattern),
    activeTrackSlots: { partA: 0, partB: 0, bass2: 0, kick: 0, snare: 0, closedHat: 0, openHat: 0, sampler: 0 },
    songStructure: [],
    tempo: aiSong.globals.tempo,
    timeSignature: aiSong.globals.timeSignature ?? DEFAULT_TIME_SIGNATURE,
    swing: aiSong.globals.swing ?? DEFAULT_SWING,
    ambianceUrl: '',
    backgroundImage: '',
    ...ttsPhrasesFor(tracks.sampler),
    ...(automationLanes.length > 0 ? { automationLanes } : {}),
    ...songModulationOf(log, aiSong.modulation),
  };

  // Count converted elements
  const notesConverted = countNotes(tracks);

  return {
    song,
    report: {
      tracksConverted: Object.keys(tracks).length,
      notesConverted,
      warnings: log.warnings,
      mappedParams: log.mappedParams
    }
  };
}

/**
 * v1.1: every pattern a track plays becomes a slot, every `song` row a
 * Song Mode measure. Pattern params on the 303 tracks become per-slot
 * `trackParamStorage`; pattern-local lanes are tiled onto the song timeline.
 */
function convertSongBlock(aiSong: AISongData, block: ResolvedAISongBlock, { log, newLaneId }: StoreEditsContext): AISongStoreEdits {
  const steps = block.stepCount;
  for (const id of block.unusedPatterns) {
    log.warn(`patterns.${id}`, `patterns.${id} is never played by song — skipped.`);
  }

  const label = (id: string) => (aiSong.patterns ? `patterns.${id}.` : '');
  const converted = new Map<string, Pattern>();
  const patternFor = (id: string): Pattern => {
    let pattern = converted.get(id);
    if (!pattern) {
      pattern = withAILocks(convertPattern(log, block.patterns[id].tracks, steps, label(id)), block.patterns[id].locks);
      converted.set(id, pattern);
    }
    return pattern;
  };

  const trackStorage = createEmptyTrackStorage();
  const live = convertPattern(log, {}, steps);
  let tracksConverted = 0;
  let notesConverted = 0;
  for (const track of AI_SONG_TRACK_NAMES) {
    const key = AI_TRACK_TO_TRACK_KEY[track];
    const ids = block.slots[track];
    ids.forEach((id, slot) => {
      trackStorage[key][slot] = patternFor(id)[key];
      const tracks = block.patterns[id].tracks;
      if (tracks[track] === undefined) {
        if (aiSong.song) {
          log.warn(`patterns.${id}.tracks.${track}`, `song plays pattern ${id} on ${track}, but pattern ${id} has no ${track} track — silent.`);
        }
        return;
      }
      notesConverted += countNotes({ [track]: tracks[track] });
    });
    if (ids.some((id) => block.patterns[id].tracks[track] !== undefined)) tracksConverted++;
    if (ids.length > 0) Object.assign(live, { [key]: patternFor(ids[0])[key] });
  }

  const firstTracks = (track: AISongTrackName): AISongTracks =>
    block.slots[track].length > 0 ? block.patterns[block.slots[track][0]].tracks : {};
  const firstPath = (track: AISongTrackName): string =>
    block.slots[track].length > 0 ? `${label(block.slots[track][0])}tracks.${track}` : `tracks.${track}`;
  const samplerBanks = collectSamplerBanks(block);
  const params = convertParams(
    log,
    { synthA: firstTracks('synthA').synthA, synthB: firstTracks('synthB').synthB, bass2: firstTracks('bass2').bass2 },
    samplerBanks,
    { synthA: firstPath('synthA'), synthB: firstPath('synthB'), bass2: firstPath('bass2'), sampler: 'patterns.*.tracks.sampler' },
  );
  const trackParamStorage = buildTrackParamStorage(log, block, params, label);

  const songStructure: SongMeasure[] = block.measures.map((measure) => {
    const row = {} as SongMeasure;
    for (const track of AI_SONG_TRACK_NAMES) row[AI_TRACK_TO_TRACK_KEY[track]] = measure[track];
    return row;
  });

  const tiled = tilePatternAutomation(block);
  for (const issue of tiled.issues) log.warn(issue.field, issue.message);
  const automationLanes = [...buildAutomationLanes(log, newLaneId, aiSong), ...buildTiledLanes(log, newLaneId, tiled.lanes)];
  warnUnplayedLanes(log, aiSong, block);

  const song: SavedSongData = {
    // v4: the song meter is written. The arrangement (v5) is derived from
    // songStructure on load, the same migration every v1–v4 song takes.
    version: 4,
    pattern: live,
    params,
    trackStorage,
    activeTrackSlots: deriveActiveTrackSlotsFromStructure(songStructure),
    songStructure,
    tempo: aiSong.globals.tempo,
    timeSignature: aiSong.globals.timeSignature ?? DEFAULT_TIME_SIGNATURE,
    swing: aiSong.globals.swing ?? DEFAULT_SWING,
    stepCount: steps,
    ambianceUrl: '',
    backgroundImage: '',
    ...ttsPhrasesFor(samplerBanks),
    ...(trackParamStorage ? { trackParamStorage } : {}),
    ...(automationLanes.length > 0 ? { automationLanes } : {}),
    ...songModulationOf(log, aiSong.modulation),
  };

  return {
    song,
    report: {
      tracksConverted,
      notesConverted,
      warnings: log.warnings,
      mappedParams: log.mappedParams
    }
  };
}

/**
 * Generate track storage from pattern
 */
function generateTrackStorage(pattern: Pattern): Record<string, unknown> {
  return {
    partA: Array(8).fill(null).map((_, i) => i === 0 ? pattern.partA : null),
    partB: Array(8).fill(null).map((_, i) => i === 0 ? pattern.partB : null),
    bass2: Array(8).fill(null).map((_, i) => i === 0 ? pattern.bass2 : null),
    kick: Array(8).fill(null).map((_, i) => i === 0 ? pattern.kick : null),
    snare: Array(8).fill(null).map((_, i) => i === 0 ? pattern.snare : null),
    closedHat: Array(8).fill(null).map((_, i) => i === 0 ? pattern.closedHat : null),
    openHat: Array(8).fill(null).map((_, i) => i === 0 ? pattern.openHat : null),
    sampler: Array(8).fill(null).map((_, i) => i === 0 ? pattern.sampler : null)
  };
}
