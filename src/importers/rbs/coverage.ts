/**
 * What a saved song holds that the `.rbs` file does not (#1815): one warning
 * per thing, naming it. Automation lanes are in `laneExport.ts`, parameter
 * locks in `lockEvents.ts`, and the waveforms in `rbsEncoders.ts`.
 *
 * Only what the song actually uses is named: a setting at its default, or on a
 * part with no notes, has no warning.
 */

import { DEFAULT_KICK_PARAMS, DEFAULT_SNARE_PARAMS, DEFAULT_CLOSED_HAT_PARAMS, DEFAULT_OPEN_HAT_PARAMS } from '../../constants/instrumentDefaults';
import { getDrumKitDefaults } from '../../engines/DrumKitPresets';
import { isAudioClip } from '../../arrangement/model';
import { isChannelAudible, isFlatEq4, normalizeMixer } from '../../audio/mixer/model';
import { normalizeSongNoteFx } from '../../sequencer/noteFx/params';
import { chainIsActive } from '../../sequencer/noteFx/types';
import { hasActiveModulation } from '../../audio/modulation/model';
import type { TrackKey } from '../../constants/appDefaults';
import type { DrumKitType, Note, PartSequence, SavedSongData, SynthParams } from '../../types';
import type { MixerStrip } from '../../types/song';
import { PART_LABELS } from './exportLabels';

export interface CoverageContext {
  /** The parts whose notes the file holds. */
  parts: readonly TrackKey[];
  /** The sequences each part plays in the exported song (bars or the one loop). */
  sequences: (part: TrackKey) => readonly (PartSequence | null | undefined)[];
  songMode: boolean;
  drumKit: DrumKitType;
  /** Hyphon steps per pattern. */
  stepCount: number;
  /** 32-step patterns are written at half length. */
  collapse32: boolean;
}

const DRUM_PARTS = ['kick', 'snare', 'closedHat', 'openHat'] as const;
type DrumPart = (typeof DRUM_PARTS)[number];

const isDrum = (part: TrackKey): part is DrumPart => (DRUM_PARTS as readonly string[]).includes(part);

const DRUM_DEFAULTS = {
  kick: DEFAULT_KICK_PARAMS,
  snare: DEFAULT_SNARE_PARAMS,
  closedHat: DEFAULT_CLOSED_HAT_PARAMS,
  openHat: DEFAULT_OPEN_HAT_PARAMS,
} as const;

const notes = (sequences: readonly (PartSequence | null | undefined)[]): Note[] =>
  sequences.flatMap((seq) => seq?.steps.filter((n): n is Note => !!n) ?? []);

/** Note fields the file holds, and the ones that only shape how a slide or a sample is read. */
const WRITTEN_NOTE_FIELDS = new Set(['note', 'velocity', 'length', 'slide', 'slideType', 'slideFromMidi', 'slideFormant', 'slideFromFormant']);

const NOTE_FIELD_NAMES: Record<string, string> = {
  pan: 'pan',
  delaySend: 'delay send',
  reverbSend: 'reverb send',
  drive: 'drive',
  probability: 'probability',
  microtiming: 'microtiming',
  retrigger: 'retrigger',
  chord: 'chords (only the root is written)',
};

/** Whether a note field at this value changes nothing. */
function isNeutralNoteValue(field: string, value: unknown): boolean {
  if (value === undefined || value === null || value === false) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (field === 'probability') return value === 1;
  if (field === 'retrigger') return value === 0 || value === 1;
  return value === 0;
}

function noteFieldWarnings(part: TrackKey, partNotes: Note[]): string[] {
  const lost = new Set<string>();
  for (const note of partNotes) {
    for (const [field, value] of Object.entries(note)) {
      if (!WRITTEN_NOTE_FIELDS.has(field) && !isNeutralNoteValue(field, value)) lost.add(NOTE_FIELD_NAMES[field] ?? field);
    }
  }
  const warnings = [...lost].map((name) => `${PART_LABELS[part]} per-step ${name} is not exported.`);
  if (isDrum(part) && new Set(partNotes.map((n) => n.velocity)).size > 1) {
    warnings.push(`${PART_LABELS[part]} per-step velocity is not exported: every hit is written the same.`);
  }
  return warnings;
}

function mixerWarnings(data: SavedSongData, parts: readonly TrackKey[]): string[] {
  const mixer = normalizeMixer(data.mixer);
  const warnings: string[] = [];
  for (const part of parts) {
    const strip: MixerStrip = mixer[part];
    const label = PART_LABELS[part];
    const lost: string[] = [];
    if (!isFlatEq4(strip.eq)) lost.push('EQ');
    if (strip.reverbSend > 0) lost.push('reverb send');
    warnings.push(...lost.map((name) => `${label} ${name} is not exported.`));
    if (!isChannelAudible(mixer, part)) warnings.push(`${label} is muted in Hyphon, but ReBirth will play its notes.`);
  }
  return warnings;
}

/** Audio tracks with something on the timeline: ReBirth has no audio tracks. */
function audioTrackWarnings(data: SavedSongData): string[] {
  const used = new Set((data.arrangement?.clips ?? []).filter(isAudioClip).map((clip) => clip.track));
  return [...used].map((id) => {
    const name = data.audioTracks?.find((t) => t.id === id)?.name ?? id;
    return `Audio track "${name}" is not exported: ReBirth has no audio tracks.`;
  });
}

const distortionSwitchOnly = (label: string) =>
  `${label} distortion is written as ReBirth's on/off switch: its amount and shape are not exported.`;

const SUBTRACTIVE_WAVEFORMS = new Set(['sawtooth', 'square', 'sine', 'triangle']);

function synthWarnings(part: 'partA' | 'partB', params: SynthParams): string[] {
  const label = PART_LABELS[part];
  const is303 = params.waveform === '303-saw' || params.waveform === '303-sqr';
  const lost: string[] = [];
  if (params.drive || (params.distortionSource && params.distortionSource !== 'none')) lost.push(distortionSwitchOnly(label));
  // A 303 voice has its own filter and envelope and no delay of its own.
  if (!is303) {
    if (SUBTRACTIVE_WAVEFORMS.has(params.waveform)) {
      lost.push(`${label} plays Hyphon's ${params.waveform} synth: ReBirth plays it on a TB-303, without its envelope.`);
    }
    if (params.delayMix > 0) {
      lost.push(`${label} delay is written as a send to ReBirth's delay: its time and feedback are not exported.`);
    }
    if (params.filterType && params.filterType !== 'lp') lost.push(`${label} ${params.filterType} filter is not exported.`);
  }
  return lost;
}

/** Drum knobs the kit sets and ReBirth has no byte mapping for (level and pan are written). */
function drumParamWarnings(data: SavedSongData, part: DrumPart, drumKit: DrumKitType): string[] {
  const params = data.params[part] as unknown as Record<string, unknown> | undefined;
  if (!params) return [];
  const fresh = DRUM_DEFAULTS[part] as unknown as Record<string, unknown>;
  const preset = getDrumKitDefaults(drumKit)[part] as unknown as Record<string, unknown>;
  return Object.keys(params)
    .filter((key) => key !== 'pan' && key !== 'volume' && typeof params[key] === 'number'
      && params[key] !== fresh[key] && params[key] !== preset[key])
    .map((key) => `${PART_LABELS[part]} ${key} is not exported: ReBirth plays its own kit settings.`);
}

function partWarnings(data: SavedSongData, part: TrackKey, ctx: CoverageContext): string[] {
  const sequences = ctx.sequences(part);
  const partNotes = notes(sequences);
  if (partNotes.length === 0) return [];

  const warnings = noteFieldWarnings(part, partNotes);
  const label = PART_LABELS[part];
  const stepLanes = new Set(
    sequences.flatMap((seq) =>
      Object.entries(seq?.automation ?? {}).filter(([, values]) => values.some((v) => v !== null)).map(([param]) => param),
    ),
  );
  warnings.push(...[...stepLanes].map((param) => `Automation not exported: ${label} per-step ${param} (ReBirth has no such knob).`));

  if (part === 'partA') warnings.push(...synthWarnings(part, data.params.synthA));
  else if (part === 'partB') warnings.push(...synthWarnings(part, data.params.synthB));
  else if (part === 'bass2') {
    if (data.params.bass2?.drive) warnings.push(distortionSwitchOnly(label));
  } else if (isDrum(part)) warnings.push(...drumParamWarnings(data, part, ctx.drumKit));
  return warnings;
}

function noteFxWarnings(data: SavedSongData, ctx: CoverageContext): string[] {
  const chains = normalizeSongNoteFx(data.noteFx);
  return ctx.parts.flatMap((part) => {
    if (part !== 'partA' && part !== 'partB' && part !== 'bass2') return [];
    return chainIsActive(chains[part]) && notes(ctx.sequences(part)).length
      ? [`${PART_LABELS[part]} note effects are not exported: the file holds the programmed notes.`]
      : [];
  });
}

function timingWarnings(data: SavedSongData, ctx: CoverageContext): string[] {
  const warnings: string[] = [];
  const all = ctx.parts.flatMap((part) => ctx.sequences(part));
  if (ctx.collapse32 && ctx.stepCount === 32) {
    const dropped = all.reduce(
      (sum, seq) => sum + (seq?.steps.length === 32 ? seq.steps.filter((n, i) => i % 2 === 1 && n && seq.steps[i - 1]).length : 0),
      0,
    );
    warnings.push(
      "32-step patterns are squeezed into ReBirth's 16 steps, so each plays in half the time"
      + (dropped ? `; ${dropped} note(s) on the odd steps are dropped.` : '.'),
    );
  } else if (ctx.stepCount < 16) {
    warnings.push(`${ctx.stepCount}-step patterns are padded with rests to ReBirth's 16.`);
  }
  if (!ctx.songMode && Object.values(data.trackLengths ?? {}).some((length) => length !== undefined && length < ctx.stepCount)) {
    warnings.push('Per-track pattern lengths are not exported: every ReBirth pattern is written at full length.');
  }
  const [num, den] = data.timeSignature ?? [4, 4];
  if (num !== 4 || den !== 4) warnings.push(`The ${num}/${den} time signature is not exported: ReBirth plays 4/4.`);
  if (data.tempoMap?.tempo.length) warnings.push(`Tempo changes are not exported: ReBirth plays the whole song at ${data.tempo} BPM.`);
  if (hasActiveModulation(data.modulation)) warnings.push('Modulators are not exported: the knobs they move stand still in ReBirth.');
  if (data.tempoMap?.meter.length) warnings.push('Time signature changes are not exported: ReBirth plays 4/4.');
  return warnings;
}

/** Knobs a pattern slot recalls in Song Mode that differ from the ones written. */
function slotKnobWarnings(data: SavedSongData, ctx: CoverageContext): string[] {
  if (!ctx.songMode || !data.trackParamStorage) return [];
  const banks = [['partA', 'synthA'], ['partB', 'synthB'], ['bass2', 'bass2']] as const;
  return banks.flatMap(([part, key]) => {
    if (!ctx.parts.includes(part)) return [];
    const written = data.params[key] as unknown as Record<string, unknown> | undefined;
    const slots = (data.trackParamStorage?.[key] ?? []).flatMap((slot, index) => {
      const differs = !!slot && Object.entries(slot).some(([knob, value]) => value !== undefined && value !== written?.[knob]);
      return differs && notes([(data.trackStorage as Record<string, (PartSequence | null)[]> | undefined)?.[part]?.[index]]).length
        ? [index + 1]
        : [];
    });
    return slots.length
      ? [`${PART_LABELS[part]} knob settings of pattern slot(s) ${slots.join(', ')} are not exported: every pattern plays the current knobs.`]
      : [];
  });
}

/** The master chain and what else sits outside the parts. */
function deviceWarnings(data: SavedSongData): string[] {
  const warnings = ['The master compressor is not exported: ReBirth\'s compressor is left off.'];
  const graph = data.audioGraph;
  if (graph && (graph.graph || graph.presetId !== 'classic-electribe')) {
    warnings.push('Patch bay changes (modules, cables and their settings) are not exported.');
  }
  for (const plugin of data.wam2?.plugins ?? []) {
    warnings.push(`Plugin "${plugin.packageId}" is not exported: ReBirth has no plugins.`);
  }
  const pcf = data.pcfFilter;
  if (pcf?.enabled) {
    if (pcf.filterType === 'hp') warnings.push('The PCF high-pass mode is not exported: ReBirth gets band-pass.');
    if (Object.values(pcf.target).filter(Boolean).length > 1) {
      warnings.push("ReBirth's PCF sits on one device: the other PCF targets are not exported.");
    }
    if (pcf.pattern.some((v) => v !== 0)) warnings.push('The PCF step pattern is not exported: ReBirth gets its pattern 1.');
  }
  return warnings;
}

/** Every warning for what `data` holds and the file will not. */
export function unexportedSettings(data: SavedSongData, ctx: CoverageContext): string[] {
  const sounding = ctx.parts.filter((part) => notes(ctx.sequences(part)).length > 0);
  return [
    ...timingWarnings(data, ctx),
    ...ctx.parts.flatMap((part) => partWarnings(data, part, ctx)),
    ...mixerWarnings(data, sounding),
    ...noteFxWarnings(data, ctx),
    ...slotKnobWarnings(data, ctx),
    ...audioTrackWarnings(data),
    ...deviceWarnings(data),
  ];
}
