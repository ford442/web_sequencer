/**
 * RBS Exporter — write ReBirth RB-338 compatible `.rbs` files from Hyphon songs.
 *
 * Supports IFF CAT RB40 pattern-mode and song-mode (GLOB + DEVL + TRKL/TRAK) export.
 */

import type { HyphonAutomationLane, HyphonSong, RbsTrakEvent } from './types';
import type { DrumKitType, Note, PartSequence, ResolvedTrakEvent, SavedSongData, UnifiedAutomationLane } from '../../types';
import type { TrackKey } from '../../constants/appDefaults';
import { isTrakPatternSelectEvent, resolveTrakEventKind } from './trakControllers';
import { bakeArrangementForRbs } from './arrangementBake';
import { normalizeArrangement } from '../../arrangement/model';
import { MAX_TRACK_PATTERN_SLOTS } from '../../constants';
import { buildIffRbsFile, type Tb303DeviceParams } from './iffBuilder';
import { swingPercentToRbsShuffle } from './shuffle';
import {
  chooseTb303Tune,
  encodeTb303Bar,
  opensWithSlide,
  readTb303Bar,
  type Tb303Bar,
  type Tb303ExportReport,
} from './tb303Export';
import { MIXR_PCF_DEVICE_ID } from './devlLayout';
import { PCF_DEFAULTS, semitonesToTune } from './rebirthFormat';
import { resolveSongMeter } from '../../utils/songMeter';
import { summarizeInvalidNoteNames } from '../../utils/musicTheory';
import {
  buildDrumPatternFromHyphon,
  buildDrumPatternsFromTrackStorage,
  collectExportWarnings,
  holdsNotes,
  SAMPLER_NOT_EXPORTED_WARNING,
  pcfSettingsToDevlPayload,
  synthParamsToTb303DeviceParams,
} from './rbsEncoders';
import {
  buildSongModeTrakTracks,
  countUsedPatternSlots,
  summarizePatternSelectUsage,
} from './trakExport';
import {
  DEFAULT_RBS_EXPORT_OPTIONS,
  type RbsExportOptions,
  type RbsExportResult,
} from './exporter-types';
import { lockWarnings, type LockedTb303 } from './lockEvents';
import { allLanesLost, laneTrakEvents, type LaneExportContext } from './laneExport';
import { buildRbsMix, DRUM_LEVEL_DEFAULT, shadowedKnobWarnings, type RbsMix } from './mixerExport';
import { unexportedSettings } from './coverage';
import { TRAK_TRACK_INDEX, type Tb303Step, type DrumPattern } from './types';

interface Tb303Device {
  patterns: Tb303Step[][];
  /** TUNE transposition in semitones. */
  tune: number;
}

/**
 * Whether pattern `slot` should slide out of its last step: every bar that
 * follows it in the song opens on a glided-into note.
 */
function slidesIntoNextBar(
  structure: Array<Record<string, number | null>>,
  column: TrackKey,
  slot: number,
  bars: readonly Tb303Bar[],
): boolean {
  let followed = false;
  for (let i = 0; i + 1 < structure.length; i++) {
    if (structure[i][column] !== slot) continue;
    const next = structure[i + 1][column];
    if (next === null || next === undefined || !bars[next] || !opensWithSlide(bars[next])) return false;
    followed = true;
  }
  return followed;
}

/** The values the device chunks hold, by TRAK controller: where a knob goes when its lane ends. */
function restValues(
  tb303A: Tb303DeviceParams,
  tb303B: Tb303DeviceParams,
  pcf: ReturnType<typeof pcfSettingsToDevlPayload>,
  mix: RbsMix,
  drumTrack: number,
): LaneExportContext['restValue'] {
  const tb303 = (p: Tb303DeviceParams) =>
    [undefined, undefined, p.tune, p.cutoff, p.resonance, p.envMod, p.decay, p.accent, p.waveform];
  return (trackIndex, controllerId) => {
    if (trackIndex === TRAK_TRACK_INDEX.MIXER) {
      // Controllers 6 + 6·channel + (level, pan, delay send, dist).
      const channel = mix.channels[Math.floor((controllerId - 6) / 6)];
      return channel && [channel.level, channel.pan, channel.delaySend, channel.dist][(controllerId - 6) % 6];
    }
    if (trackIndex === drumTrack) {
      return mix.drumParams.find((p) => p.offset === controllerId)?.value ?? DRUM_LEVEL_DEFAULT;
    }
    if (trackIndex === TRAK_TRACK_INDEX.TB303_1) return tb303(tb303A)[controllerId];
    if (trackIndex === TRAK_TRACK_INDEX.TB303_2) return tb303(tb303B)[controllerId];
    if (trackIndex === TRAK_TRACK_INDEX.PCF) {
      return [undefined, pcf.cutoff, pcf.resonance, pcf.envAmount][controllerId] ?? PCF_DEFAULTS[controllerId];
    }
    return undefined;
  };
}

/** `Array.isArray` narrows a single sequence to `PartSequence & any[]`; this keeps the element type. */
function isPartSequenceBank(value: unknown): value is PartSequence[] {
  return Array.isArray(value);
}

export class RbsExporter {
  private options: RbsExportOptions;

  constructor(options: Partial<RbsExportOptions> = {}) {
    this.options = { ...DEFAULT_RBS_EXPORT_OPTIONS, ...options };
  }

  setOptions(options: Partial<RbsExportOptions>): void {
    this.options = { ...this.options, ...options };
  }

  getOptions(): RbsExportOptions {
    return { ...this.options };
  }

  /** Export HyphonSong to raw `.rbs` bytes. */
  exportToBytes(song: HyphonSong, options?: Partial<RbsExportOptions>): { bytes: Uint8Array; warnings: string[] } {
    const opts = { ...this.options, ...options };
    const warnings = collectExportWarnings(song);
    /** Step names the TB-303 encoder had to leave out as rests (`name → steps`). */
    const skippedNotes = new Map<string, number>();

    if (opts.versionTarget === '1.5') {
      warnings.push('ReBirth has no separate v1.5 song format here: wrote an RBS 4.2 file with TB-303 #2 left empty.');
    }

    const collapse = opts.collapse32Steps;
    // Trim every sequence to the song length first: step arrays never shrink
    // when LEN goes down, so a 16-step song can still carry 32 stored steps.
    const stepCount = song.stepCount;
    if (stepCount !== undefined && stepCount !== 16 && stepCount !== 32 && stepCount > 16) {
      warnings.push(
        `${stepCount}-step patterns can't be represented in ReBirth (16 steps) — exporting the first 16 steps of each pattern.`,
      );
    }
    const fit = (seq: PartSequence | null | undefined): PartSequence => {
      const s = seq ?? { steps: Array<Note | null>(16).fill(null) };
      return stepCount === undefined ? s : { ...s, steps: s.steps.slice(0, stepCount) };
    };
    const arrangement = song.songArrangement;
    const isSongExport = opts.mode === 'song' && arrangement?.mode === 'song';

    if (isSongExport && arrangement?.exportWarnings?.length) warnings.push(...arrangement.exportWarnings);

    if (opts.mode === 'song' && !isSongExport) {
      warnings.push('Song-mode export requested but no song arrangement present — writing pattern mode.');
    }

    const drumKit = opts.drumKit === 'auto'
      ? (song.params.drumKit ?? '808')
      : opts.drumKit;

    const include303B = opts.versionTarget === '2.0' && opts.include303B;

    let tb303A: Tb303Device | undefined;
    let tb303B: Tb303Device | undefined;
    let drumPattern: DrumPattern | DrumPattern[] | undefined;
    const report: Tb303ExportReport = { droppedSlides: 0, foldedNotes: 0 };

    if (isSongExport && arrangement) {
      const slotCount = Math.min(
        MAX_TRACK_PATTERN_SLOTS,
        countUsedPatternSlots(arrangement.trackStorage),
      );

      if (slotCount > MAX_TRACK_PATTERN_SLOTS) {
        warnings.push(
          `Song uses ${slotCount} pattern slots; Hyphon supports ${MAX_TRACK_PATTERN_SLOTS} per track — exporting first ${MAX_TRACK_PATTERN_SLOTS} slots.`,
        );
      }

      const exportSlots = Math.min(MAX_TRACK_PATTERN_SLOTS, slotCount);

      const structure = arrangement.songStructure;
      const encodeBank = (slots: (PartSequence | null)[], column: TrackKey): Tb303Device => {
        const bars = slots.slice(0, exportSlots).map((seq) => readTb303Bar(fit(seq), collapse, skippedNotes));
        const tune = chooseTb303Tune(bars);
        const patterns = bars.map((bar, slot) => encodeTb303Bar(
          bar,
          tune,
          slidesIntoNextBar(structure, column, slot, bars),
          report,
        ));
        return { patterns, tune };
      };

      tb303A = encodeBank(arrangement.trackStorage.partA, 'partA');
      tb303B = include303B
        ? encodeBank(
          opts.tb303BSource === 'bass2' ? arrangement.trackStorage.bass2 : arrangement.trackStorage.partB,
          'partB',
        )
        : undefined;

      const ts = arrangement.trackStorage;
      const fitSlots = (slots: (PartSequence | null)[]) => slots.map((seq) => (seq ? fit(seq) : null));
      drumPattern = buildDrumPatternsFromTrackStorage(
        {
          kick: fitSlots(ts.kick),
          snare: fitSlots(ts.snare),
          closedHat: fitSlots(ts.closedHat),
          openHat: fitSlots(ts.openHat),
        },
        exportSlots,
        collapse,
        drumKit,
      );
    } else {
      const encodeLoop = (track: TrackKey): Tb303Device => {
        const bar = readTb303Bar(fit(this.resolvePartSequence(song, track)), collapse, skippedNotes);
        const tune = chooseTb303Tune([bar]);
        return { patterns: [encodeTb303Bar(bar, tune, opensWithSlide(bar), report)], tune };
      };
      tb303A = encodeLoop(opts.tb303ASource);
      tb303B = include303B ? encodeLoop(opts.tb303BSource) : undefined;
      drumPattern = buildDrumPatternFromHyphon(
        {
          ...song.pattern,
          kick: fit(song.pattern.kick),
          snare: fit(song.pattern.snare),
          closedHat: fit(song.pattern.closedHat),
          openHat: fit(song.pattern.openHat),
        },
        collapse,
        drumKit,
      );
    }

    const metaA = song.rbsMetadata?.tb303AParams;
    const metaB = song.rbsMetadata?.tb303BParams;
    const synthOf = (track: TrackKey) =>
      (track === 'bass2' ? song.params.bass2 ?? song.params.synthB : track === 'partB' ? song.params.synthB : song.params.synthA);

    const tb303AParams = {
      ...synthParamsToTb303DeviceParams(synthOf(opts.tb303ASource), metaA),
      tune: semitonesToTune(tb303A?.tune ?? 0),
    };
    const tb303BParams = {
      ...synthParamsToTb303DeviceParams(synthOf(opts.tb303BSource), metaB),
      tune: semitonesToTune(tb303B?.tune ?? 0),
    };
    if (report.droppedSlides > 0) {
      warnings.push(
        `${report.droppedSlides} slide(s) start after a gap; ReBirth can only slide out of a held note, so they were left out.`,
      );
    }
    if (report.foldedNotes > 0) {
      warnings.push(
        `${report.foldedNotes} TB-303 note(s) did not fit ReBirth's range and were moved by octaves.`,
      );
    }

    let pcfPayload: ReturnType<typeof pcfSettingsToDevlPayload> | undefined;
    let pcfRoute: number = MIXR_PCF_DEVICE_ID.OFF;
    if (opts.includePcf) {
      const pcf = song.rbsMetadata?.pcfSettings ?? (song.pcfFilter ? {
        enabled: song.pcfFilter.enabled,
        cutoff: song.pcfFilter.cutoff,
        resonance: song.pcfFilter.resonance,
        envAmount: song.pcfFilter.envAmount,
        decay: song.pcfFilter.decay,
        filterType: song.pcfFilter.filterType === 'lp' ? 'lp' as const : 'bp' as const,
        pattern: [...song.pcfFilter.pattern],
        target: { ...song.pcfFilter.target },
        waveIndex: 1,
      } : undefined);

      if (pcf) {
        pcfPayload = pcfSettingsToDevlPayload(pcf);
        // ReBirth's PCF sits on one device.
        if (pcf.enabled) {
          if (pcf.target.tb303A) pcfRoute = MIXR_PCF_DEVICE_ID.TB303_1;
          else if (pcf.target.tb303B) pcfRoute = MIXR_PCF_DEVICE_ID.TB303_2;
          else if (pcf.target.drums) pcfRoute = drumKit === '909' ? MIXR_PCF_DEVICE_ID.TR909 : MIXR_PCF_DEVICE_ID.TR808;
        }
      } else {
        pcfPayload = { enabled: false };
      }
    } else {
      pcfPayload = { enabled: false };
    }

    const shuffle = swingPercentToRbsShuffle(song.swing);
    const playMode: 0 | 1 = isSongExport ? 1 : 0;
    const loopStartBars = isSongExport ? (arrangement!.loopStart ?? 0) : 0;
    const loopEndBars = isSongExport
      ? (arrangement!.loopEnd ?? Math.max(1, arrangement!.songStructure.length))
      : 1;

    const lockedDevice = (trackIndex: number, source: 'partA' | 'partB' | 'bass2', column: TrackKey, knobs: LockedTb303['knobs']): LockedTb303 => ({
      trackIndex,
      slots: arrangement!.trackStorage[source].map((seq) => (seq ? fit(seq) : null)),
      bars: arrangement!.songStructure.map((row) => row[column]),
      knobs,
    });
    const source = song.exportSource;
    const secondTb303 = include303B ? (opts.tb303BSource === 'bass2' ? 'bass2' : 'synthB') : null;
    const parts: TrackKey[] = [opts.tb303ASource, ...(include303B ? [opts.tb303BSource] : []), 'kick', 'snare', 'closedHat', 'openHat'];
    const bank = isSongExport ? arrangement.trackStorage : undefined;
    const sequences = (part: TrackKey) => (part === 'sampler' ? [] : bank ? bank[part] : [song.pattern[part]]);
    const sounding = new Set(parts.filter((part) => sequences(part).some(hasNotes)));
    const mix = source ? buildRbsMix(source.data, { sounding, secondTb303, drumKit }) : undefined;
    if (mix) warnings.push(...mix.warnings);

    let laneEvents: RbsTrakEvent[] | undefined;
    if (source && mix && isSongExport) {
      const preserved = [...(arrangement.trakEvents ?? []), ...(arrangement.trakParamEvents ?? [])];
      const drumTrack = drumKit === '909' ? TRAK_TRACK_INDEX.TR909 : TRAK_TRACK_INDEX.TR808;
      warnings.push(...shadowedKnobWarnings(mix, preserved, drumKit));
      const lanes = laneTrakEvents(source.lanes, {
        secondTb303,
        halve: collapse,
        drumKit,
        sounding,
        drumVolumes: mix.drumVolumes,
        restValue: restValues(tb303AParams, tb303BParams, pcfPayload, mix, drumTrack),
        preserved,
      });
      laneEvents = lanes.events;
      warnings.push(...lanes.warnings);
      if (pcfRoute === MIXR_PCF_DEVICE_ID.OFF && laneEvents.some((ev) => ev.trackIndex === TRAK_TRACK_INDEX.PCF)) {
        warnings.push("Automation not heard: MASTER PCF moves are written, but ReBirth's PCF is not switched to a device.");
      }
    } else if (source) {
      warnings.push(...allLanesLost(source.lanes, 'a ReBirth pattern holds no knob moves; export in Song Mode'));
    }

    const trakTracks = isSongExport
      ? buildSongModeTrakTracks(song, {
        laneEvents,
        tb303BSource: opts.tb303BSource,
        slotsInUse: countUsedPatternSlots(arrangement.trackStorage),
        locks: {
          halve: collapse,
          devices: [
            lockedDevice(TRAK_TRACK_INDEX.TB303_1, 'partA', 'partA', tb303AParams),
            ...(include303B ? [lockedDevice(TRAK_TRACK_INDEX.TB303_2, opts.tb303BSource === 'bass2' ? 'bass2' : 'partB', 'partB', tb303BParams)] : []),
          ],
        },
      })
      : undefined;
    const { sampler, ...loop } = song.pattern;
    warnings.push(...lockWarnings(
      { ...(isSongExport ? arrangement.trackStorage : Object.fromEntries(Object.entries(loop).map(([key, seq]) => [key, [seq]]))), sampler },
      [opts.tb303ASource, ...(include303B ? [opts.tb303BSource] : [])],
      isSongExport,
    ));

    if (source) {
      warnings.push(...unexportedSettings(source.data, {
        parts,
        sequences,
        songMode: isSongExport,
        drumKit,
        stepCount: stepCount ?? song.pattern.partA.steps.length,
        collapse32: collapse,
      }));
    }

    if (isSongExport && arrangement?.trakEvents?.length) {
      const usage = summarizePatternSelectUsage(arrangement.trakEvents);
      if (usage.maxPatternIndex >= MAX_TRACK_PATTERN_SLOTS) {
        warnings.push(
          `Arrangement references pattern index ${usage.maxPatternIndex}; Hyphon maps to ${MAX_TRACK_PATTERN_SLOTS} slots per track.`,
        );
      }
    }

    const bytes = buildIffRbsFile({
      playMode,
      tempoBpm: song.tempo,
      shuffle,
      loopStartBars,
      loopEndBars,
      songName: opts.songName ?? song.metadata.name,
      devl: {
        tb303ASteps: tb303A?.patterns,
        tb303BSteps: tb303B?.patterns,
        tb303AParams,
        tb303BParams: include303B ? tb303BParams : undefined,
        drumPattern,
        drumKit,
        pcf: pcfPayload,
        mixrPcfId: pcfRoute,
        mixerChannels: mix?.channels,
        drumKnobs: mix?.drumParams,
        shufflePatterns: shuffle > 0,
      },
      trakTracks,
    });

    const skippedWarning = summarizeInvalidNoteNames(skippedNotes);
    if (skippedWarning) warnings.push(skippedWarning);

    return { bytes, warnings: [...new Set(warnings)] };
  }

  exportToBlob(song: HyphonSong, options?: Partial<RbsExportOptions>): RbsExportResult {
    try {
      const { bytes, warnings } = this.exportToBytes(song, options);
      const blob = new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' });
      return { success: true, blob, bytes, warnings };
    } catch (err) {
      return {
        success: false,
        warnings: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private resolvePartSequence(song: HyphonSong, track: TrackKey): PartSequence {
    const pattern = song.pattern;
    if (track === 'sampler') {
      return { steps: Array<Note | null>(16).fill(null) };
    }
    // Legacy songs may carry a bank array here even though Pattern types it as one sequence.
    const seq: PartSequence | PartSequence[] | null | undefined = pattern[track];
    if (isPartSequenceBank(seq)) {
      return seq[0] ?? { steps: Array<Note | null>(16).fill(null) };
    }
    return seq ?? { steps: Array<Note | null>(16).fill(null) };
  }
}

/** Export HyphonSong as a downloadable `.rbs` Blob. */
export function exportRbsFile(
  song: HyphonSong,
  options?: Partial<RbsExportOptions>,
): Blob {
  const exporter = new RbsExporter(options);
  const result = exporter.exportToBlob(song);
  if (!result.success || !result.blob) {
    throw new Error(result.error ?? 'RBS export failed');
  }
  return result.blob;
}

const hasNotes = (seq: PartSequence | null | undefined) => !!seq?.steps.some((n) => n !== null);

/**
 * Which Hyphon track takes ReBirth's second TB-303: SYNTH B when it plays
 * anything, else BASS 2. There is no third 303, so a BASS 2 line that differs
 * from SYNTH B is reported.
 */
export function pickTb303BSource(song: HyphonSong): { source: 'partB' | 'bass2'; warning?: string } {
  const storage = song.songArrangement?.mode === 'song' ? song.songArrangement.trackStorage : undefined;
  const sequences = (track: 'partB' | 'bass2') =>
    (storage ? storage[track] : [song.pattern[track]]).filter(hasNotes);
  const partB = sequences('partB');
  const bass2 = sequences('bass2');
  if (partB.length === 0) return { source: 'bass2' };
  const dropped = bass2.length > 0 && JSON.stringify(bass2) !== JSON.stringify(partB);
  return {
    source: 'partB',
    ...(dropped ? { warning: 'BASS 2 is not exported: ReBirth has two TB-303s, taken by SYNTH A and SYNTH B.' } : {}),
  };
}

const HYPHON_LANE_TARGETS = new Set<HyphonAutomationLane['target']>([
  'synthA', 'synthB', 'bass2', 'kick', 'snare', 'closedHat', 'openHat', 'master',
]);

function asPartSlots(raw: unknown): (PartSequence | null)[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((slot) => {
    if (slot && typeof slot === 'object' && 'steps' in slot) {
      return slot as PartSequence;
    }
    return null;
  });
}

function unifiedLanesToHyphon(lanes?: UnifiedAutomationLane[]): HyphonAutomationLane[] | undefined {
  if (!lanes?.length) return undefined;
  const converted: HyphonAutomationLane[] = [];
  for (const lane of lanes) {
    if (!HYPHON_LANE_TARGETS.has(lane.target as HyphonAutomationLane['target'])) continue;
    converted.push({
      target: lane.target as HyphonAutomationLane['target'],
      parameter: lane.parameter,
      name: lane.name,
      points: lane.points.map((p) => [p.step, p.value]),
      interpolation: lane.interpolation,
      originalRange: lane.originalRange ?? [0, 1],
    });
  }
  return converted.length > 0 ? converted : undefined;
}

export function resolvedTrakToRbsEvents(events: ResolvedTrakEvent[]): RbsTrakEvent[] {
  return events.map((ev) => ({
    deltaTicks: 0,
    absoluteTicks: ev.tick,
    trackIndex: ev.trackIndex,
    controllerId: ev.ctrlId,
    value: ev.value,
    eventKind: ev.eventKind ?? resolveTrakEventKind(ev.trackIndex, ev.ctrlId),
  }));
}

/** True when song mode is active or the arrangement uses more than slot 0. */
export function shouldExportRbsSongMode(
  data: SavedSongData,
  isSongModeActive?: boolean,
): boolean {
  if (isSongModeActive) return true;
  const structure = data.songStructure as Array<Record<string, number | null>> | undefined;
  if (!structure?.length) return false;
  for (const measure of structure) {
    if (!measure) continue;
    for (const value of Object.values(measure)) {
      if (typeof value === 'number' && value > 0) return true;
    }
  }
  return false;
}

export interface HyphonSongFromSavedExtras {
  trakEvents?: ResolvedTrakEvent[] | null;
  isSongModeActive?: boolean;
  /** The kit Hyphon is playing. */
  drumKit?: DrumKitType;
}

/** Build a HyphonSong from saved project data for export (includes arrangement when present). */
export function hyphonSongFromSavedData(
  data: SavedSongData,
  extras: HyphonSongFromSavedExtras = {},
): HyphonSong {
  const ts = data.trackStorage as Record<string, unknown> | undefined;
  const structure = (data.songStructure ?? []) as Array<Record<string, number | null>>;
  const trakFromData = data.rbsTrakEvents?.length
    ? resolvedTrakToRbsEvents(data.rbsTrakEvents)
    : undefined;
  const trakFromRef = extras.trakEvents?.length
    ? resolvedTrakToRbsEvents(extras.trakEvents)
    : undefined;
  const trakEvents = trakFromRef ?? trakFromData;

  const isSong = shouldExportRbsSongMode(data, extras.isSongModeActive);
  const meter = resolveSongMeter(data);

  const song: HyphonSong = {
    version: 1,
    metadata: {
      name: data.pattern ? 'Hyphon Song' : 'Untitled',
      importedFrom: 'rbs',
      importedAt: new Date(),
    },
    tempo: data.tempo,
    timeSignature: meter.timeSignature,
    swing: meter.swing,
    stepCount: meter.stepCount,
    pattern: data.pattern,
    params: {
      synthA: data.params.synthA,
      synthB: data.params.synthB,
      bass2: data.params.bass2,
      kick: data.params.kick,
      snare: data.params.snare,
      closedHat: data.params.closedHat,
      openHat: data.params.openHat,
      drumKit: extras.drumKit ?? (data.params.kick ? '808' : undefined),
    },
    automation: unifiedLanesToHyphon(data.automationLanes),
    pcfFilter: data.pcfFilter,
  };

  // The song is the arrangement timeline (#1494): bake it, so trims, gaps
  // and one-shot tails export as they play, rather than the projection.
  const linear = normalizeArrangement(data.arrangement);
  const timeline = isSong ? linear : null;
  const lanes: NonNullable<HyphonSong['exportSource']>['lanes'] = {
    lanes: data.automationLanes ?? [],
    arrangement: linear,
    stepCount: meter.stepCount,
    measureStepCounts: structure.map(() => meter.stepCount),
  };
  song.exportSource = { data, lanes, drumKit: extras.drumKit ?? '808' };
  if (ts && timeline && timeline.clips.length > 0) {
    const baked = bakeArrangementForRbs(timeline, ts as Parameters<typeof bakeArrangementForRbs>[1], {
      stepCount: meter.stepCount,
      trackLengths: meter.trackLengths,
    });
    const measures = baked.songStructure.length;
    lanes.measureStepCounts = baked.measureStepCounts;
    // Pattern selects in preserved TRAK events name the old slots; the baked
    // structure supplies its own. Knob moves are kept.
    const paramEvents = trakEvents?.filter(
      (ev) => !isTrakPatternSelectEvent(ev.trackIndex, ev.controllerId, ev.eventKind),
    );
    song.songArrangement = {
      mode: 'song',
      trackStorage: baked.trackStorage,
      songStructure: baked.songStructure,
      loopStart: data.rbsLoopStart != null ? Math.min(data.rbsLoopStart, measures - 1) : undefined,
      loopEnd: data.rbsLoopEnd != null ? Math.min(data.rbsLoopEnd, measures) : undefined,
      ...(paramEvents?.length ? { trakParamEvents: paramEvents } : {}),
      exportWarnings: holdsNotes(ts.sampler) ? [...baked.warnings, SAMPLER_NOT_EXPORTED_WARNING] : baked.warnings,
    };
  } else if (ts && structure.length > 0) {
    song.songArrangement = {
      mode: isSong ? 'song' : 'pattern',
      trackStorage: {
        partA: asPartSlots(ts.partA),
        partB: asPartSlots(ts.partB),
        bass2: asPartSlots(ts.bass2),
        kick: asPartSlots(ts.kick),
        snare: asPartSlots(ts.snare),
        closedHat: asPartSlots(ts.closedHat),
        openHat: asPartSlots(ts.openHat),
      },
      songStructure: structure,
      activeTrackSlots: data.activeTrackSlots,
      loopStart: data.rbsLoopStart,
      loopEnd: data.rbsLoopEnd,
      trakEvents,
      trackParamStorage: data.trackParamStorage,
    };
  }

  return song;
}

export default RbsExporter;
