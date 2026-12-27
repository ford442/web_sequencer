import { log } from '@/utils/log';
import type {
  RawRbsData, RbsGlobData, RbsTrakEvent, RbsTrakData, RbsSongData, PcfSettings, Tb303PatternA,
} from '../types';
import { TICKS_PER_BAR, TRAK_TRACK_INDEX } from '../types';
import { isTrakPatternSelectEvent, resolveTrakEventKind, TB303_TRAK_CONTROLLER } from '../trakControllers';
import type { RbsParserError, IffChunk } from '../parser-types';
import { MAX_TRAK_EVENTS, SUPPORTED_VERSIONS } from '../parser-types';
import { drumBankHasTriggers, inferDevicesPresent } from '../deviceInference';
import { rbsShuffleToSwingPercent, RBS_SHUFFLE_NEUTRAL } from '../shuffle';
import { decodeTrakPayload } from '../trakCodec';
import { HEAD_MAGIC, HEAD_VERSION } from '../rebirthFormat';
import {
  DEVL_CHUNK_IDS,
  parseTb303DeviceChunk,
  parseTr808DeviceChunk,
  parseTr909DeviceChunk,
  parseDevlPcfChunk,
  parseDevlMixrPcfDeviceId,
  buildPcfSettingsFromDevl,
  disabledPcfSettings,
} from '../devlLayout';
import type { ParserBinaryContext } from './parserContext';
import { readAsciiString } from './binaryIO';
import {
  generateEmptyTb303Pattern,
  generateEmptyTb303PatternB,
  generateEmptyDrumPattern,
} from './mockData';

export function validateVersion(version: string): RbsParserError | null {
  if (!SUPPORTED_VERSIONS.includes(version)) {
    return {
      type: 'UNSUPPORTED_VERSION',
      version,
      supported: [...SUPPORTED_VERSIONS],
    };
  }
  return null;
}

export function detectIffTruncation(ctx: ParserBinaryContext, chunks: IffChunk[]): RbsParserError | null {
  for (const chunk of chunks) {
    const paddedSize = chunk.size + (chunk.size % 2);
    const end = chunk.offset + paddedSize;
    if (end > ctx.fileSize) {
      return {
        type: 'CORRUPTED_DATA',
        section: 'iff',
        details: `Truncated chunk "${chunk.id}" (payload ends at ${end}, file size ${ctx.fileSize})`,
        offset: chunk.offset,
      };
    }
  }
  return null;
}

export function parseIffChunks(ctx: ParserBinaryContext): IffChunk[] {
  const chunks: IffChunk[] = [];
  if (ctx.fileSize < 12) return chunks;

  const magic = readAsciiString(ctx, 0, 4);
  if (magic !== 'CAT ') {
    return chunks;
  }

  const rootSize = ctx.dataView.getUint32(4, false);
  let pos = 12;

  const formType = readAsciiString(ctx, 8, 4);
  log.debug(`[RbsParser] IFF CAT form detected: ${formType}, root size ${rootSize}`);

  const maxPos = Math.min(ctx.fileSize, 8 + rootSize);
  while (pos + 8 <= maxPos) {
    const id = readAsciiString(ctx, pos, 4);
    if (!id || id.charCodeAt(0) < 32) break;
    const size = ctx.dataView.getUint32(pos + 4, false);
    const payloadEnd = pos + 8 + size + (size % 2);
    if (payloadEnd > ctx.fileSize) {
      chunks.push({ id, size, offset: pos + 8 });
      break;
    }
    chunks.push({ id, size, offset: pos + 8 });
    pos += 8 + size;
    if (size % 2 === 1) pos++;
  }

  return chunks;
}

export function parseNestedChunks(
  ctx: ParserBinaryContext,
  parentOffset: number,
  parentSize: number,
): IffChunk[] {
  const chunks: IffChunk[] = [];
  let pos = parentOffset + 4;
  const maxPos = parentOffset + parentSize;

  while (pos + 8 <= maxPos) {
    const id = readAsciiString(ctx, pos, 4);
    if (!id || id.charCodeAt(0) < 32) break;
    const size = ctx.dataView.getUint32(pos + 4, false);
    const payloadEnd = pos + 8 + size + (size % 2);
    if (payloadEnd > parentOffset + parentSize && payloadEnd > ctx.fileSize) {
      chunks.push({ id, size, offset: pos + 8 });
      break;
    }
    chunks.push({ id, size, offset: pos + 8 });
    pos += 8 + size;
    if (size % 2 === 1) pos++;
  }

  return chunks;
}

/** Shown when a file carries the text header Hyphon used to write. */
export const OLD_HYPHON_EXPORT_MESSAGE =
  'This .rbs was written by an older Hyphon exporter and is not a real ReBirth file. ' +
  'Export it again from the saved Hyphon project.';

/** True for the pre-fix Hyphon export, whose HEAD was a text string. */
export function isOldHyphonExport(ctx: ParserBinaryContext, chunk: IffChunk): boolean {
  return readAsciiString(ctx, chunk.offset, Math.min(chunk.size, 14)) === 'ReBirth RB-338';
}

/**
 * Version of an RBS file from its `HEAD` chunk (`[T[T`, 0xBC, major, minor).
 * Every 4.x file is what ReBirth 2.0 / 2.0.1 writes; other majors are reported
 * as they are so `validateVersion` can refuse them.
 */
export function parseIffHead(ctx: ParserBinaryContext, chunk: IffChunk): string {
  const hasMagic =
    chunk.size >= 8 && HEAD_MAGIC.every((byte, i) => ctx.rawBytes[chunk.offset + i] === byte);
  if (!hasMagic) return 'unknown';
  const major = ctx.rawBytes[chunk.offset + HEAD_MAGIC.length];
  const minor = ctx.rawBytes[chunk.offset + HEAD_MAGIC.length + 1];
  return major === HEAD_VERSION[0] ? '2.0' : `${major}.${minor}`;
}

export function parseIffGlob(ctx: ParserBinaryContext, chunk: IffChunk): RbsGlobData {
  const o = chunk.offset;
  const playMode = ctx.rawBytes[o] === 1 ? 1 : 0;
  const tempoRaw = ctx.dataView.getUint32(o + 2, false);
  const tempo = tempoRaw > 0 ? tempoRaw / 1000 : 120;
  const loopStartTicks = ctx.dataView.getUint32(o + 6, false);
  const loopEndTicks = ctx.dataView.getUint32(o + 10, false);
  const shuffle = ctx.rawBytes[o + 14] ?? RBS_SHUFFLE_NEUTRAL;
  const vintage = ctx.rawBytes[o + 0x1ea] || 0;

  return {
    playMode,
    tempo,
    shuffle,
    loopStart: Math.floor(loopStartTicks / TICKS_PER_BAR),
    loopEnd: Math.floor(loopEndTicks / TICKS_PER_BAR),
    vintage,
  };
}

export function defaultGlob(): RbsGlobData {
  return { playMode: 0, tempo: 120, shuffle: RBS_SHUFFLE_NEUTRAL, loopStart: 0, loopEnd: 0, vintage: 0 };
}

export function parseDevlPatterns(
  ctx: ParserBinaryContext,
  devlChunks: IffChunk[],
  _hasDevlCatalog: boolean,
): RbsSongData['patternBanks'] {
  const banks: RbsSongData['patternBanks'] = {
    tb303A: [],
    tb303B: [],
    drums808: [],
    drums909: [],
  };

  let tb303DeviceIndex = 0;

  for (const chunk of devlChunks) {
    const chunkId = chunk.id;

    if (chunkId === DEVL_CHUNK_IDS.TB303) {
      const patterns = parseTb303DeviceChunk(ctx.rawBytes, chunk.offset, chunk.size);
      if (tb303DeviceIndex === 0) {
        banks.tb303A.push(...patterns);
      } else {
        banks.tb303B.push(...patterns);
      }
      tb303DeviceIndex++;
      continue;
    }

    if (chunkId === DEVL_CHUNK_IDS.TR808) {
      banks.drums808.push(...parseTr808DeviceChunk(ctx.rawBytes, chunk.offset, chunk.size));
      continue;
    }

    if (chunkId === DEVL_CHUNK_IDS.TR909) {
      banks.drums909.push(...parseTr909DeviceChunk(ctx.rawBytes, chunk.offset, chunk.size));
    }
  }

  if (banks.tb303A.length === 0) {
    const legacyA = devlChunks.find((c) => c.id === '3031' || c.id === '303A');
    if (legacyA) {
      banks.tb303A.push(...parseTb303DeviceChunk(ctx.rawBytes, legacyA.offset, legacyA.size));
    }
  }
  if (banks.tb303B.length === 0) {
    const legacyB = devlChunks.find((c) => c.id === '3032' || c.id === '303B');
    if (legacyB) {
      banks.tb303B.push(...parseTb303DeviceChunk(ctx.rawBytes, legacyB.offset, legacyB.size));
    }
  }

  return banks;
}

export function parseDevlPcfSettings(ctx: ParserBinaryContext, devlChunks: IffChunk[]): PcfSettings {
  const pcfChunk = devlChunks.find((c) => c.id === DEVL_CHUNK_IDS.PCF);
  const mixrChunk = devlChunks.find((c) => c.id === DEVL_CHUNK_IDS.MIXR);

  if (!pcfChunk) {
    return disabledPcfSettings();
  }

  const pcfData = parseDevlPcfChunk(ctx.rawBytes, pcfChunk.offset);
  const mixrPcfId = mixrChunk
    ? parseDevlMixrPcfDeviceId(ctx.rawBytes, mixrChunk.offset)
    : 0;

  return buildPcfSettingsFromDevl(pcfData, mixrPcfId);
}

export function parseSingleTrak(
  ctx: ParserBinaryContext,
  chunk: IffChunk,
  index: number,
  name: string,
): RbsTrakData {
  const payload = ctx.rawBytes.subarray(chunk.offset, chunk.offset + chunk.size);
  let previous = 0;
  const events: RbsTrakEvent[] = decodeTrakPayload(payload, MAX_TRAK_EVENTS).map((ev) => {
    const deltaTicks = ev.tick - previous;
    previous = ev.tick;
    return {
      deltaTicks,
      absoluteTicks: ev.tick,
      trackIndex: index,
      controllerId: ev.ctrl,
      value: ev.value,
      eventKind: resolveTrakEventKind(index, ev.ctrl),
    };
  });

  return { trackIndex: index, trackName: name, eventCount: events.length, events };
}

/** The value a track's tick-0 event gives a controller, if it has one. */
function initialValue(track: RbsTrakData | undefined, controllerId: number): number | undefined {
  let value: number | undefined;
  for (const ev of track?.events ?? []) {
    if (ev.absoluteTicks > 0) break;
    if (ev.controllerId === controllerId) value = ev.value;
  }
  return value;
}

/**
 * In song mode ReBirth takes each knob from the track's tick-0 event, not from
 * the device chunk, so the parsed device settings follow the events.
 */
function applySongKnobs<T extends Tb303PatternA>(patterns: T[], track: RbsTrakData | undefined): T[] {
  const knob = (controllerId: number, fallback: number) => initialValue(track, controllerId) ?? fallback;
  return patterns.map((pattern) => ({
    ...pattern,
    tune: knob(TB303_TRAK_CONTROLLER.TUNE, pattern.tune ?? 64),
    cutoff: knob(TB303_TRAK_CONTROLLER.CUTOFF, pattern.cutoff),
    resonance: knob(TB303_TRAK_CONTROLLER.RESONANCE, pattern.resonance),
    envMod: knob(TB303_TRAK_CONTROLLER.ENVMOD, pattern.envMod),
    decay: knob(TB303_TRAK_CONTROLLER.DECAY, pattern.decay),
    accent: knob(TB303_TRAK_CONTROLLER.ACCENT, pattern.accent),
    waveform: knob(TB303_TRAK_CONTROLLER.WAVEFORM, pattern.waveform) === 0 ? 0 : 1,
  }));
}

/** The pattern a device opens on: its `pattern` byte, or its tick-0 event in song mode. */
function selectedPattern(
  devlChunks: IffChunk[],
  ctx: ParserBinaryContext,
  chunkId: string,
  occurrence: number,
  track: RbsTrakData | undefined,
  songMode: boolean,
): number {
  const chunk = devlChunks.filter((c) => c.id === chunkId)[occurrence];
  const stored = chunk ? ctx.rawBytes[chunk.offset + 1] : 0;
  const event = songMode ? initialValue(track, TB303_TRAK_CONTROLLER.PATTERN_SELECT) : undefined;
  return event ?? stored;
}

/**
 * Song swing of the file: the GLOB shuffle amount when the patterns that play
 * anything have their shuffle flag on, straight when none does.
 */
function songSwing(glob: RbsGlobData, banks: RbsSongData['patternBanks']): number {
  const used = [
    ...[...banks.tb303A, ...banks.tb303B].filter((p) => p.steps.some((s) => s.note >= 0)),
    ...[...banks.drums808, ...banks.drums909].filter((p) =>
      [p.kick, p.snare, p.closedHat, p.openHat].some((hits) => hits.some(Boolean)),
    ),
  ];
  const straight = used.length > 0 && !used.some((p) => p.shuffle);
  return rbsShuffleToSwingPercent(straight ? RBS_SHUFFLE_NEUTRAL : glob.shuffle);
}

export function parseTrklTracks(ctx: ParserBinaryContext, trklChunks: IffChunk[]): RbsTrakData[] {
  const trackNames = [
    'Mixer',
    'TB-303 #1',
    'TB-303 #2',
    'TR-808',
    'TR-909',
    'Delay',
    'Distortion',
    'PCF',
    'Compressor',
  ];
  const tracks: RbsTrakData[] = [];

  for (let i = 0; i < trklChunks.length; i++) {
    const chunk = trklChunks[i];
    if (chunk.id !== 'TRAK') continue;

    const trackIndex = tracks.length;
    const track = parseSingleTrak(
      ctx,
      chunk,
      trackIndex,
      trackNames[trackIndex] || `Track ${trackIndex}`,
    );
    tracks.push(track);
  }

  return tracks;
}

export function parseIffSongData(ctx: ParserBinaryContext, topChunks: IffChunk[]): RawRbsData | null {
  const headChunk = topChunks.find(c => c.id === 'HEAD');
  const globChunk = topChunks.find(c => c.id === 'GLOB');
  const catChunks = topChunks.filter(c => c.id === 'CAT ');

  if (!headChunk) return null;

  ctx.onProgress?.(10);

  const version = parseIffHead(ctx, headChunk);
  const glob = globChunk ? parseIffGlob(ctx, globChunk) : defaultGlob();

  ctx.onProgress?.(20);

  let devlChunks: IffChunk[] = [];
  let trklChunks: IffChunk[] = [];
  for (const cat of catChunks) {
    const formType = readAsciiString(ctx, cat.offset, 4);
    if (formType === 'DEVL') {
      devlChunks = parseNestedChunks(ctx, cat.offset, cat.size);
    } else if (formType === 'TRKL') {
      trklChunks = parseNestedChunks(ctx, cat.offset, cat.size);
    }
  }

  ctx.onProgress?.(40);

  const hasDevlCatalog = devlChunks.length > 0;
  const patternBanks = parseDevlPatterns(ctx, devlChunks, hasDevlCatalog);

  ctx.onProgress?.(70);

  const tracks = parseTrklTracks(ctx, trklChunks);
  const tb303ATrack = tracks[TRAK_TRACK_INDEX.TB303_1];
  const tb303BTrack = tracks[TRAK_TRACK_INDEX.TB303_2];
  const songMode = glob.playMode === 1;
  if (songMode) {
    patternBanks.tb303A = applySongKnobs(patternBanks.tb303A, tb303ATrack);
    patternBanks.tb303B = applySongKnobs(patternBanks.tb303B, tb303BTrack);
  }

  ctx.onProgress?.(90);

  let maxTick = 0;
  const usedPatterns = new Set<number>();
  for (const track of tracks) {
    for (const evt of track.events) {
      if (evt.absoluteTicks > maxTick) maxTick = evt.absoluteTicks;
      if (isTrakPatternSelectEvent(evt.trackIndex, evt.controllerId, evt.eventKind)) {
        usedPatterns.add(evt.value);
      }
    }
  }
  // An event on a bar line opens that bar, and the loop end counts too.
  const totalLengthBars = Math.max(Math.floor(maxTick / TICKS_PER_BAR) + 1, songMode ? glob.loopEnd : 1);

  const songData: RbsSongData = {
    glob,
    patternBanks,
    tracks,
    totalLengthTicks: maxTick,
    totalLengthBars,
    usedPatternCount: usedPatterns.size || 1,
  };

  const selectedA = selectedPattern(devlChunks, ctx, DEVL_CHUNK_IDS.TB303, 0, tb303ATrack, songMode);
  const selectedB = selectedPattern(devlChunks, ctx, DEVL_CHUNK_IDS.TB303, 1, tb303BTrack, songMode);
  const tb303PatternA = patternBanks.tb303A[selectedA] ?? patternBanks.tb303A[0] ?? generateEmptyTb303Pattern();
  const tb303PatternB = patternBanks.tb303B[selectedB] ?? patternBanks.tb303B[0] ?? generateEmptyTb303PatternB();
  // Both drum machines are always in the file; take the one that plays.
  const drumBank = drumBankHasTriggers(patternBanks.drums808) || !drumBankHasTriggers(patternBanks.drums909)
    ? { id: DEVL_CHUNK_IDS.TR808, patterns: patternBanks.drums808, track: tracks[TRAK_TRACK_INDEX.TR808] }
    : { id: DEVL_CHUNK_IDS.TR909, patterns: patternBanks.drums909, track: tracks[TRAK_TRACK_INDEX.TR909] };
  const selectedDrums = selectedPattern(devlChunks, ctx, drumBank.id, 0, drumBank.track, songMode);
  const drums = drumBank.patterns[selectedDrums] ?? drumBank.patterns[0] ?? generateEmptyDrumPattern();

  const pcf = hasDevlCatalog
    ? parseDevlPcfSettings(ctx, devlChunks)
    : disabledPcfSettings();

  const baseName = `RBS Song (${version})`;
  const rawData: RawRbsData = {
    version,
    project: {
      name: baseName,
      author: 'Imported from RBS',
      tempo: glob.tempo || 120,
      timeSignatureNum: 4,
      timeSignatureDen: 4,
      // GLOB shuffle is 0–127 (0 = none); project.swing is song percent.
      swing: songSwing(glob, patternBanks),
      patternLength: 16,
      createdAt: new Date(),
      sourceSoftware: 'ReBirth RB-338',
    },
    tb303PatternA,
    tb303PatternB,
    drums,
    pcf,
    automation: [],
    songData,
    parsePath: 'iff',
  };
  rawData.devicesPresent = inferDevicesPresent(rawData);

  return rawData;
}
