/**
 * IFF CAT RB40 byte builders for RBS export (RBS42-aligned).
 * Shared between RbsExporter and test fixtures.
 */

import type { DrumPattern, Tb303Step } from './types';
import {
  TB303_CHUNK_PAYLOAD_SIZE,
  TB303_FLAG_ACCENT,
  TB303_FLAG_REST,
  TB303_FLAG_SLIDE,
  TB303_FLAG_TRANSPOSE_DOWN,
  TB303_FLAG_TRANSPOSE_UP,
  TB303_PATTERN_COUNT,
  TB303_PATTERN_DATA_OFFSET,
  TB303_PATTERN_SIZE,
  TB303_STEP_OFFSET_IN_PATTERN,
  TB303_STEP_SIZE,
  TR808_CHUNK_PAYLOAD_SIZE,
  TR808_PATTERN_COUNT,
  TR808_PATTERN_DATA_OFFSET,
  TR808_PATTERN_SIZE,
  TR808_STEP_INSTRUMENT_COUNT,
  TR808_STEP_OFFSET_IN_PATTERN,
  TR808_CLOSED_HAT_COLUMN,
  TR808_OPEN_HAT_COLUMN,
  TR909_CHUNK_PAYLOAD_SIZE,
  TR909_PATTERN_DATA_OFFSET,
  TR909_CLOSED_HAT_COLUMN,
  TR909_OPEN_HAT_COLUMN,
  MIXR_CHUNK_PAYLOAD_SIZE,
  PCF_CHUNK_PAYLOAD_SIZE,
} from './devlLayout';
import { TRKL_TRACK_COUNT } from './trakExport';
import { encodeTrakPayload, TICKS_PER_TRAK_POSITION, type TrakTickEvent } from './trakCodec';
import {
  COMP_DEFAULTS,
  DELAY_DEFAULTS,
  DIST_DEFAULTS,
  GLOB_MOD_FTP,
  GLOB_MOD_NAME,
  GLOB_MOD_WWW,
  GLOB_SIZE,
  HEAD_COPYRIGHT,
  HEAD_COPYRIGHT_OFFSET,
  HEAD_MAGIC,
  HEAD_SIZE,
  HEAD_VERSION,
  MIXER_DEFAULTS,
  PCF_DEFAULTS,
  TB303_DEFAULTS,
  TB303_ORIGIN_MIDI,
  TR808_DEFAULTS,
  TR909_DEFAULTS,
  USRI_SIZE,
  USRI_TITLE_MAX,
} from './rebirthFormat';
import { TICKS_PER_BAR } from './types';
import { NEUTRAL_CHANNEL, type RbsChannel } from './mixerExport';

export function writeU32BE(val: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, val >>> 0, false);
  return buf;
}

export function writeAscii(s: string, len = s.length): Uint8Array {
  const buf = new Uint8Array(len);
  for (let i = 0; i < Math.min(len, s.length); i++) {
    buf[i] = s.charCodeAt(i);
  }
  return buf;
}

export function wrapIffChunk(id: string, payload: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(8 + payload.length + (payload.length % 2));
  chunk.set(writeAscii(id, 4), 0);
  chunk.set(writeU32BE(payload.length), 4);
  chunk.set(payload, 8);
  return chunk;
}

export function wrapNestedCat(formType: string, innerChunks: Uint8Array[]): Uint8Array {
  const innerSize = 4 + innerChunks.reduce((sum, c) => sum + c.length, 0);
  const cat = new Uint8Array(8 + innerSize);
  cat.set(writeAscii('CAT ', 4), 0);
  cat.set(writeU32BE(innerSize), 4);
  cat.set(writeAscii(formType, 4), 8);
  let pos = 12;
  for (const chunk of innerChunks) {
    cat.set(chunk, pos);
    pos += chunk.length;
  }
  return cat;
}

/**
 * Encode one TB-303 step for the DEVL "303 " chunk: tone 0..12 plus RBS42
 * flags. A set bit 4 means rest. A note outside the three octaves a step can
 * hold is folded back by octaves (the exporter shifts with TUNE first). A rest
 * writes the pitch it was imported with (`restPitch`) so ReBirth plays the same
 * rest note-on; one without writes 0.
 */
export function encodeDevlTb303Step(step: Tb303Step): [number, number] {
  const isRest = step.note < 0;
  let flags =
    (isRest ? TB303_FLAG_REST : 0) |
    (step.slide ? TB303_FLAG_SLIDE : 0) |
    (step.accent ? TB303_FLAG_ACCENT : 0);
  const pitchClass = isRest ? step.restPitch : step.note;
  if (pitchClass === undefined) return [0, flags];

  let relative = (step.octave + 1) * 12 + pitchClass - TB303_ORIGIN_MIDI;
  while (relative < -12) relative += 12;
  while (relative > 24) relative -= 12;
  if (relative > 12) {
    flags |= TB303_FLAG_TRANSPOSE_UP;
    relative -= 12;
  } else if (relative < 0) {
    flags |= TB303_FLAG_TRANSPOSE_DOWN;
    relative += 12;
  }
  return [relative, flags];
}

export interface Tb303DeviceParams {
  cutoff?: number;
  resonance?: number;
  envMod?: number;
  decay?: number;
  accent?: number;
  waveform?: 0 | 1;
  /** TUNE knob, 64 = centred; semitone-quantised (see `tuneToSemitones`). */
  tune?: number;
}

function emptyTb303Step(index: number): Tb303Step {
  return { index, note: -1, octave: 2, accent: false, slide: false, tie: false, gate: 100 };
}

function normalizeTb303PatternSteps(patternSteps: Tb303Step[] = []): Tb303Step[] {
  if (patternSteps.length >= 16) {
    return patternSteps.slice(0, 16);
  }
  return [
    ...patternSteps,
    ...Array.from({ length: 16 - patternSteps.length }, (_, i) => emptyTb303Step(patternSteps.length + i)),
  ];
}

function isTb303StepArray(value: Tb303Step[] | Tb303Step[][]): value is Tb303Step[] {
  return value.length === 0 || !Array.isArray(value[0]);
}

/**
 * Build the "303 " device chunk payload (1097 bytes). All 32 patterns are
 * written: an unused one is 16 rests.
 */
export function buildDevl303ChunkPayload(
  patternSteps: Tb303Step[] | Tb303Step[][] = [],
  params: Tb303DeviceParams = {},
  shuffle = false,
): Uint8Array {
  const payload = new Uint8Array(TB303_CHUNK_PAYLOAD_SIZE);
  payload.set(TB303_DEFAULTS, 0);
  payload[2] = params.tune ?? TB303_DEFAULTS[2];
  payload[3] = params.cutoff ?? TB303_DEFAULTS[3];
  payload[4] = params.resonance ?? TB303_DEFAULTS[4];
  payload[5] = params.envMod ?? TB303_DEFAULTS[5];
  payload[6] = params.decay ?? TB303_DEFAULTS[6];
  payload[7] = params.accent ?? TB303_DEFAULTS[7];
  payload[8] = params.waveform ?? TB303_DEFAULTS[8];

  const patterns: Tb303Step[][] = isTb303StepArray(patternSteps)
    ? [patternSteps]
    : patternSteps;

  for (let p = 0; p < TB303_PATTERN_COUNT; p++) {
    const steps = normalizeTb303PatternSteps(patterns[p]);
    const patternOffset = TB303_PATTERN_DATA_OFFSET + p * TB303_PATTERN_SIZE;
    payload[patternOffset] = shuffle ? 1 : 0;
    payload[patternOffset + 1] = 16;
    for (let s = 0; s < 16; s++) {
      const stepOffset = patternOffset + TB303_STEP_OFFSET_IN_PATTERN + s * TB303_STEP_SIZE;
      const [pitch, flags] = encodeDevlTb303Step(steps[s]);
      payload[stepOffset] = pitch;
      payload[stepOffset + 1] = flags;
    }
  }

  return payload;
}

export function buildDevlPcfChunkPayload(options: {
  enabled?: boolean;
  cutoff?: number;
  resonance?: number;
  envAmount?: number;
  wave?: number;
  decay?: number;
  filterType?: 'lp' | 'bp';
} = {}): Uint8Array {
  const payload = new Uint8Array(PCF_CHUNK_PAYLOAD_SIZE);
  payload.set(PCF_DEFAULTS, 0);
  payload[0] = options.enabled === false ? 0 : 1;
  payload[1] = options.cutoff ?? PCF_DEFAULTS[1];
  payload[2] = options.resonance ?? PCF_DEFAULTS[2];
  payload[3] = options.envAmount ?? PCF_DEFAULTS[3];
  payload[4] = options.wave ?? PCF_DEFAULTS[4];
  payload[5] = options.decay ?? PCF_DEFAULTS[5];
  if (options.filterType) payload[6] = options.filterType === 'lp' ? 1 : 0;
  return payload;
}

/** `MIXR`: master level, compressor and PCF routing, then four 12-byte channels. */
export function buildDevlMixrChunk(pcfDeviceId = 0, channels: readonly RbsChannel[] = []): Uint8Array {
  const payload = new Uint8Array(MIXR_CHUNK_PAYLOAD_SIZE);
  payload[0] = MIXER_DEFAULTS.master;
  payload[2] = pcfDeviceId;
  for (let channel = 0; channel < 4; channel++) {
    const { level, pan, delaySend, dist } = channels[channel] ?? NEUTRAL_CHANNEL;
    payload.set([1, level, pan, delaySend, dist], 16 + 12 * channel);
  }
  return payload;
}

function fixedChunk(size: number, defaults: readonly number[]): Uint8Array {
  const payload = new Uint8Array(size);
  payload.set(defaults, 0);
  return payload;
}

interface DrumLayout {
  size: number;
  defaults: readonly number[];
  patternOffset: number;
  closedHat: number;
  openHat: number;
}

const TR808_LAYOUT: DrumLayout = {
  size: TR808_CHUNK_PAYLOAD_SIZE,
  defaults: TR808_DEFAULTS,
  patternOffset: TR808_PATTERN_DATA_OFFSET,
  closedHat: TR808_CLOSED_HAT_COLUMN,
  openHat: TR808_OPEN_HAT_COLUMN,
};

const TR909_LAYOUT: DrumLayout = {
  size: TR909_CHUNK_PAYLOAD_SIZE,
  defaults: TR909_DEFAULTS,
  patternOffset: TR909_PATTERN_DATA_OFFSET,
  closedHat: TR909_CLOSED_HAT_COLUMN,
  openHat: TR909_OPEN_HAT_COLUMN,
};

/** Device knobs set over the defaults, by chunk offset (which is the TRAK controller). */
export type DeviceKnobs = ReadonlyArray<{ offset: number; value: number }>;

function buildDrumChunk(
  layout: DrumLayout,
  patterns: DrumPattern[],
  shuffle: boolean,
  knobs: DeviceKnobs = [],
): Uint8Array {
  const payload = fixedChunk(layout.size, layout.defaults);
  for (const { offset, value } of knobs) payload[offset] = value;
  for (let p = 0; p < TR808_PATTERN_COUNT; p++) {
    const patternOffset = layout.patternOffset + p * TR808_PATTERN_SIZE;
    payload[patternOffset] = shuffle ? 1 : 0;
    payload[patternOffset + 1] = 16;
    const dp = patterns[p];
    if (!dp) continue;
    for (let s = 0; s < 16; s++) {
      const stepBase = patternOffset + TR808_STEP_OFFSET_IN_PATTERN + s * TR808_STEP_INSTRUMENT_COUNT;
      if (dp.accent?.[s]) payload[stepBase] = 0x01;
      if (dp.kick[s]) payload[stepBase + 1] = 0x01;
      if (dp.snare[s]) payload[stepBase + 2] = 0x01;
      if (dp.openHat[s]) payload[stepBase + layout.openHat] = 0x01;
      if (dp.closedHat[s]) payload[stepBase + layout.closedHat] = 0x01;
    }
  }
  return payload;
}

/** Build TR-808 DEVL chunk from one or many DrumPatterns. */
export function buildDevl808ChunkFromPattern(dp: DrumPattern | DrumPattern[], shuffle = false): Uint8Array {
  return buildDrumChunk(TR808_LAYOUT, Array.isArray(dp) ? dp : [dp], shuffle);
}

/** Build TR-909 DEVL chunk from one or many DrumPatterns. */
export function buildDevl909ChunkFromPattern(dp: DrumPattern | DrumPattern[], shuffle = false): Uint8Array {
  return buildDrumChunk(TR909_LAYOUT, Array.isArray(dp) ? dp : [dp], shuffle);
}

export interface DevlOptions {
  tb303ASteps?: Tb303Step[] | Tb303Step[][];
  tb303BSteps?: Tb303Step[] | Tb303Step[][];
  tb303AParams?: Tb303DeviceParams;
  tb303BParams?: Tb303DeviceParams;
  drumPattern?: DrumPattern | DrumPattern[];
  drumKit?: '808' | '909';
  pcf?: Parameters<typeof buildDevlPcfChunkPayload>[0];
  mixrPcfId?: number;
  /** The mixer channels (303 #1, 303 #2, 808, 909); absent: a new song's. */
  mixerChannels?: readonly RbsChannel[];
  /** Knobs of the drum machine `drumKit` names. */
  drumKnobs?: DeviceKnobs;
  /** Set every pattern's shuffle flag (ReBirth applies GLOB shuffle only to flagged patterns). */
  shufflePatterns?: boolean;
}

/** The nine DEVL payloads in file order. ReBirth requires all of them. */
function buildDevicePayloads(options: DevlOptions): Array<[string, Uint8Array]> {
  const {
    tb303ASteps,
    tb303BSteps,
    tb303AParams,
    tb303BParams,
    drumPattern = [],
    drumKit = '808',
    pcf,
    mixrPcfId = 0,
    mixerChannels,
    drumKnobs,
    shufflePatterns = false,
  } = options;
  const drums = Array.isArray(drumPattern) ? drumPattern : [drumPattern];

  return [
    ['MIXR', buildDevlMixrChunk(mixrPcfId, mixerChannels)],
    ['DELY', fixedChunk(8, DELAY_DEFAULTS)],
    ['PCF ', buildDevlPcfChunkPayload(pcf)],
    ['DIST', fixedChunk(8, DIST_DEFAULTS)],
    ['COMP', fixedChunk(8, COMP_DEFAULTS)],
    ['303 ', buildDevl303ChunkPayload(tb303ASteps, tb303AParams, shufflePatterns)],
    ['303 ', buildDevl303ChunkPayload(tb303BSteps, tb303BParams, shufflePatterns)],
    ['808 ', buildDrumChunk(TR808_LAYOUT, drumKit === '808' ? drums : [], shufflePatterns, drumKit === '808' ? drumKnobs : [])],
    ['909 ', buildDrumChunk(TR909_LAYOUT, drumKit === '909' ? drums : [], shufflePatterns, drumKit === '909' ? drumKnobs : [])],
  ];
}

export function buildDevlCatalogChunk(options: DevlOptions = {}): Uint8Array {
  return wrapNestedCat('DEVL', buildDevicePayloads(options).map(([id, payload]) => wrapIffChunk(id, payload)));
}

/**
 * The value of every automatable controller as the device chunks hold it, per
 * TRAK track. In song mode ReBirth chases these tick-0 events and ignores the
 * chunks, so a song without them plays with ReBirth's new-song knobs.
 */
function initialControllerValues(payloads: Array<[string, Uint8Array]>): Array<Map<number, number>> {
  const [mixr, dely, pcf, dist, comp, tb303A, tb303B, tr808, tr909] = payloads.map(([, p]) => p);
  const fromBytes = (chunk: Uint8Array, count: number) =>
    new Map(Array.from({ length: count }, (_, ctrl): [number, number] => [ctrl, chunk[ctrl]]));

  const mixer = new Map<number, number>([[1, mixr[1]], [2, mixr[2]]]);
  for (let channel = 0; channel < 4; channel++) {
    for (let field = 0; field < 4; field++) {
      // level, pan, delay send, dist: MIXR bytes 1..4 of the channel.
      mixer.set(6 + 6 * channel + field, mixr[17 + 12 * channel + field]);
    }
  }

  return [
    mixer,
    fromBytes(tb303A, TB303_DEFAULTS.length),
    fromBytes(tb303B, TB303_DEFAULTS.length),
    fromBytes(tr808, TR808_DEFAULTS.length),
    fromBytes(tr909, TR909_DEFAULTS.length),
    fromBytes(dely, DELAY_DEFAULTS.length),
    fromBytes(dist, DIST_DEFAULTS.length),
    fromBytes(pcf, PCF_DEFAULTS.length),
    fromBytes(comp, COMP_DEFAULTS.length),
  ];
}

/** Events of one track, each `delta` engine ticks after the one before it. */
export type TrakDeltaEvents = Array<{ delta: number; ctrl: number; value: number }>;

function toTickEvents(events: TrakDeltaEvents): TrakTickEvent[] {
  let tick = 0;
  return events.map((ev) => {
    tick += ev.delta;
    return { tick, ctrl: ev.ctrl, value: ev.value };
  });
}

export function buildTrakChunkPayload(events: TrakDeltaEvents = []): Uint8Array {
  return encodeTrakPayload(toTickEvents(events));
}

function wrapTrklChunk(payloads: Uint8Array[]): Uint8Array {
  return wrapNestedCat('TRKL', payloads.map((p) => wrapIffChunk('TRAK', p)));
}

export function buildTrklChunk(trackEventLists: Array<{ events: TrakDeltaEvents }> = []): Uint8Array {
  return wrapTrklChunk(
    Array.from({ length: TRKL_TRACK_COUNT }, (_, i) => buildTrakChunkPayload(trackEventLists[i]?.events)),
  );
}

/**
 * The nine tracks of a playable song: each opens with one tick-0 event per
 * controller (ReBirth requires at least one), which the song's own tick-0
 * events replace, followed by the song's later events.
 */
function buildSongTrklChunk(
  initial: Array<Map<number, number>>,
  trackEventLists: Array<{ events: TrakDeltaEvents }>,
): Uint8Array {
  return wrapTrklChunk(initial.map((values, i) => {
    const start = new Map(values);
    const later: TrakTickEvent[] = [];
    for (const ev of toTickEvents(trackEventLists[i]?.events ?? [])) {
      if (ev.tick < TICKS_PER_TRAK_POSITION / 2) start.set(ev.ctrl, ev.value);
      else later.push(ev);
    }
    const head = [...start].map(([ctrl, value]) => ({ tick: 0, ctrl, value }));
    return encodeTrakPayload([...head, ...later]);
  }));
}

export interface IffRbsFileOptions {
  playMode?: 0 | 1;
  tempoBpm?: number;
  /** ReBirth shuffle 0..127, 0 = straight. */
  shuffle?: number;
  loopStartBars?: number;
  loopEndBars?: number;
  /** Shown in ReBirth's title bar (`USRI`). */
  songName?: string;
  devl?: DevlOptions;
  trakTracks?: Array<{ events: TrakDeltaEvents }>;
}

function writeLatin1(target: Uint8Array, offset: number, maxLength: number, value: string): void {
  for (let i = 0; i < Math.min(maxLength, value.length); i++) {
    const code = value.charCodeAt(i);
    target[offset + i] = code > 0 && code < 256 ? code : 0x3f;
  }
}

/** Assemble a complete IFF `CAT RB40` `.rbs` file: HEAD, GLOB, USRI, DEVL, TRKL. */
export function buildIffRbsFile(options: IffRbsFileOptions = {}): Uint8Array {
  const {
    playMode = 0,
    tempoBpm = 120,
    shuffle = 0,
    loopStartBars = 0,
    loopEndBars = 1,
    songName = '',
    devl = {},
    trakTracks = [],
  } = options;

  const headPayload = new Uint8Array(HEAD_SIZE);
  headPayload.set([...HEAD_MAGIC, ...HEAD_VERSION], 0);
  writeLatin1(headPayload, HEAD_COPYRIGHT_OFFSET, 128, HEAD_COPYRIGHT);

  const globPayload = new Uint8Array(GLOB_SIZE);
  globPayload[0] = playMode;
  globPayload.set(writeU32BE(Math.round(tempoBpm * 1000)), 2);
  globPayload.set(writeU32BE(loopStartBars * TICKS_PER_BAR), 6);
  globPayload.set(writeU32BE(loopEndBars * TICKS_PER_BAR), 10);
  globPayload[14] = shuffle;
  for (const field of [GLOB_MOD_NAME, GLOB_MOD_FTP, GLOB_MOD_WWW]) {
    writeLatin1(globPayload, field.offset, field.value.length, field.value);
  }

  const usriPayload = new Uint8Array(USRI_SIZE);
  writeLatin1(usriPayload, 0, USRI_TITLE_MAX, songName);

  const devicePayloads = buildDevicePayloads(devl);
  const innerChunks = [
    wrapIffChunk('HEAD', headPayload),
    wrapIffChunk('GLOB', globPayload),
    wrapIffChunk('USRI', usriPayload),
    wrapNestedCat('DEVL', devicePayloads.map(([id, payload]) => wrapIffChunk(id, payload))),
    buildSongTrklChunk(initialControllerValues(devicePayloads), trakTracks),
  ];
  return wrapNestedCat('RB40', innerChunks);
}
