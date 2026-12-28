/**
 * Hyphon automation lanes → ReBirth knob moves.
 *
 * The values are resolved by the same code live playback uses
 * (`resolveLaneTimeline`), step by step along the song, so a lane that repeats
 * every bar, a pattern-scoped lane and a clip lane each move the knob where
 * they move it in Hyphon. Every lane that ends up nowhere is returned with the
 * reason, for the export's warnings.
 */

import { resolveLaneTimeline, isParkedPcfCutoffLane, open303ParamForLane } from '../../audio/automation/laneResolver';
import { isMixLaneParam, mixLaneValue } from '../../audio/mixer/mixParams';
import { isNoteFxParameter } from '../../sequencer/noteFx/params';
import type { DrumKitType, UnifiedAutomationLane } from '../../types';
import type { TrackKey } from '../../constants/appDefaults';
import type { Arrangement } from '../../types/song';
import { MIXER_TRAK_CONTROLLER, PCF_TRAK_CONTROLLER, resolveTrakEventKind, TB303_TRAK_CONTROLLER } from './trakControllers';
import type { RbsTrakEvent } from './types';
import { TICKS_PER_BAR, TICKS_PER_STEP, TRAK_TRACK_INDEX } from './types';
import { laneTargetLabel, PART_LABELS } from './exportLabels';
import {
  DRUM_PARTS,
  drumLevelByte,
  drumLevelController,
  isDrumPart,
  levelByte,
  panByte,
  sendByte,
  type DrumPart,
} from './mixerExport';

/** What the lanes are read against: the song as it plays. */
export interface LaneExportSource {
  lanes: readonly UnifiedAutomationLane[];
  /** The linear arrangement, for the lanes its clips carry. */
  arrangement?: Arrangement | null;
  /** Hyphon steps per bar. */
  stepCount: number;
  /** Steps each bar plays (the last may be short). Absent: every bar plays `stepCount`. */
  measureStepCounts?: readonly number[];
}

export interface LaneExportContext {
  /** The Hyphon part written to TB-303 #2, or null when it is left empty. */
  secondTb303: 'synthB' | 'bass2' | null;
  /** 32-step patterns are written at half length. */
  halve: boolean;
  /** The drum machine the drum parts are written to. */
  drumKit: DrumKitType;
  /** Parts with notes in the file. */
  sounding: ReadonlySet<TrackKey>;
  /** Each drum's VOLUME relative to its kit (`RbsMix.drumVolumes`). */
  drumVolumes: Readonly<Record<DrumPart, number>>;
  /** The value the file's device chunks hold for a controller: where a knob goes when its lane ends. */
  restValue: (trackIndex: number, controllerId: number) => number | undefined;
  /**
   * Knob moves kept from an imported .rbs. A lane the import derived itself
   * (from the PCF pattern, say) does not replace them; an authored lane does.
   */
  preserved?: readonly Pick<RbsTrakEvent, 'trackIndex' | 'controllerId'>[];
}

export interface LaneExportResult {
  events: RbsTrakEvent[];
  warnings: string[];
}

/** `target` + `parameter` as the warnings name a lane. */
export function laneName(lane: Pick<UnifiedAutomationLane, 'target' | 'parameter'>): string {
  return `${laneTargetLabel(lane.target)} ${lane.parameter}`;
}

/**
 * The step accent / slide lanes an `.rbs` import derives from the pattern's own
 * flags: the notes written back already carry them.
 */
function isImportedStepFlagLane(lane: UnifiedAutomationLane): boolean {
  if (lane.source !== 'rbs') return false;
  return (
    (lane.parameter === 'accent' && lane.name.endsWith(' Accent')) ||
    (lane.parameter === 'slide' && lane.name.endsWith(' Slide'))
  );
}

/** A knob of the file, and the byte a lane value (0–1) becomes on it. */
export interface LaneDestination {
  trackIndex: number;
  controllerId: number;
  byte: (value: number) => number;
}

const knob = (value: number) => Math.max(0, Math.min(127, Math.round(value * 127)));

const NO_KNOB = { reason: 'ReBirth has no such knob' };

/** The mixer TRAK controller of a setting on channel 0..3 (303 #1, 303 #2, 808, 909). */
const mixerController = (channel: number, field: 'level' | 'pan' | 'delaySend' | 'dist') =>
  MIXER_TRAK_CONTROLLER.TB303A_MIX_LEVEL + 6 * channel + { level: 0, pan: 1, delaySend: 2, dist: 3 }[field];

/** A strip lane (`mixGain`, `mixPan`, `mixDelaySend`) on mixer channel `channel`. */
function stripDestination(parameter: string, channel: number): LaneDestination | { reason: string } {
  const to = (field: 'level' | 'pan' | 'delaySend', byte: (unit: number) => number): LaneDestination => ({
    trackIndex: TRAK_TRACK_INDEX.MIXER,
    controllerId: mixerController(channel, field),
    byte: (value) => byte(mixLaneValue(parameter, value)),
  });
  if (parameter === 'mixGain') return to('level', levelByte);
  if (parameter === 'mixPan') return to('pan', panByte);
  if (parameter === 'mixDelaySend') return to('delaySend', sendByte);
  return NO_KNOB;
}

function drumDestination(
  part: DrumPart,
  parameter: string,
  ctx: LaneExportContext,
): LaneDestination | { reason: string } {
  if (!isMixLaneParam(parameter)) return NO_KNOB;
  if (!ctx.sounding.has(part)) return { reason: 'that drum has no notes' };
  if (parameter === 'mixGain') {
    return {
      trackIndex: ctx.drumKit === '909' ? TRAK_TRACK_INDEX.TR909 : TRAK_TRACK_INDEX.TR808,
      controllerId: drumLevelController(part, ctx.drumKit),
      byte: (value) => drumLevelByte(ctx.drumVolumes[part], mixLaneValue(parameter, value)),
    };
  }
  return stripDestination(parameter, ctx.drumKit === '909' ? 3 : 2);
}

function tb303Destination(
  target: 'synthA' | 'synthB' | 'bass2',
  parameter: string,
  ctx: LaneExportContext,
): LaneDestination | { reason: string } {
  if (target !== 'synthA' && target !== ctx.secondTb303) {
    return { reason: 'ReBirth has two TB-303s and this part is not on one of them' };
  }
  const channel = target === 'synthA' ? 0 : 1;
  if (isMixLaneParam(parameter)) return stripDestination(parameter, channel);
  const trackIndex = channel === 0 ? TRAK_TRACK_INDEX.TB303_1 : TRAK_TRACK_INDEX.TB303_2;
  const onTrack = (controllerId: number): LaneDestination => ({ trackIndex, controllerId, byte: knob });
  switch (open303ParamForLane(parameter)) {
    case 'cutoff': return onTrack(TB303_TRAK_CONTROLLER.CUTOFF);
    case 'resonance': return onTrack(TB303_TRAK_CONTROLLER.RESONANCE);
    case 'envMod': return onTrack(TB303_TRAK_CONTROLLER.ENVMOD);
    case 'decay': return onTrack(TB303_TRAK_CONTROLLER.DECAY);
    case 'accent': return onTrack(TB303_TRAK_CONTROLLER.ACCENT);
    case 'volume':
      return { trackIndex: TRAK_TRACK_INDEX.MIXER, controllerId: mixerController(channel, 'level'), byte: knob };
    case 'drive':
      return {
        trackIndex: TRAK_TRACK_INDEX.MIXER,
        controllerId: mixerController(channel, 'dist'),
        byte: (value) => (value > 0 ? 1 : 0),
      };
    case 'tuning': return { reason: "TB-303 TUNE is already used to fit the notes into ReBirth's range" };
    default: return NO_KNOB;
  }
}

/** Where a lane goes in the file, or why it goes nowhere. */
export function laneDestination(
  lane: Pick<UnifiedAutomationLane, 'target' | 'parameter'>,
  ctx: LaneExportContext,
): LaneDestination | { reason: string } {
  const { target, parameter } = lane;
  if (isNoteFxParameter(parameter)) return { reason: 'ReBirth has no note effects' };
  if (target === 'synthA' || target === 'synthB' || target === 'bass2') return tb303Destination(target, parameter, ctx);
  if (isDrumPart(target)) return drumDestination(target, parameter, ctx);
  if (target === 'master') {
    const controllerId = {
      pcfCutoff: PCF_TRAK_CONTROLLER.FREQUENCY,
      pcfResonance: PCF_TRAK_CONTROLLER.RESONANCE,
      pcfEnvAmount: PCF_TRAK_CONTROLLER.AMOUNT,
    }[parameter];
    if (controllerId !== undefined) return { trackIndex: TRAK_TRACK_INDEX.PCF, controllerId, byte: knob };
  }
  return NO_KNOB;
}

/** Everything about a part's lanes of one parameter that shapes what they play. */
function laneShape(source: LaneExportSource, target: string, parameter: string): string {
  const shape = (lane: UnifiedAutomationLane, span: readonly number[]) =>
    lane.enabled && lane.target === target && lane.parameter === parameter && lane.points.length > 0
      ? [JSON.stringify([span, lane.points, lane.scope, lane.patternIndex, lane.interpolation, lane.timeline])]
      : [];
  return [
    ...source.lanes.flatMap((lane) => shape(lane, [])),
    ...(source.arrangement?.clips ?? []).flatMap((clip) =>
      ('lanes' in clip ? clip.lanes ?? [] : []).flatMap((lane) => shape(lane, [clip.startStep, clip.lengthSteps]))),
  ].sort().join();
}

/**
 * Why a drum lane on a knob several drums share is left out: ReBirth moves all
 * of them, so every sounding drum on that knob has to play the same lane.
 */
function sharedKnobReason(
  lane: UnifiedAutomationLane,
  destination: LaneDestination,
  source: LaneExportSource,
  ctx: LaneExportContext,
): string | null {
  const { target, parameter } = lane;
  if (!isDrumPart(target)) return null;
  const others = DRUM_PARTS.filter((part) => {
    if (part === target || !ctx.sounding.has(part)) return false;
    const other = drumDestination(part, parameter, ctx);
    return 'controllerId' in other && other.trackIndex === destination.trackIndex
      && other.controllerId === destination.controllerId;
  });
  const mine = laneShape(source, target, parameter);
  const differs = others.filter((part) => laneShape(source, part, parameter) !== mine
    || (parameter === 'mixGain' && ctx.drumVolumes[part] !== ctx.drumVolumes[target]));
  return differs.length
    ? `ReBirth has one such knob for ${[target, ...others].map((part) => PART_LABELS[part]).join(', ')}, which do not move together`
    : null;
}

/** The lanes written over one controller. */
const keyOf = (trackIndex: number, controllerId: number) => `${trackIndex}:${controllerId}`;

/** Every lane of the song, song lanes and clip lanes alike. */
function allLanes(source: LaneExportSource): UnifiedAutomationLane[] {
  const clipLanes = (source.arrangement?.clips ?? []).flatMap((clip) => ('lanes' in clip ? clip.lanes ?? [] : []));
  return [...source.lanes, ...clipLanes];
}

/** Warnings for a lane that has points but will not be written, or null when it can be. */
function lostReason(
  lane: UnifiedAutomationLane,
  source: LaneExportSource,
  ctx: LaneExportContext,
  kept: ReadonlySet<string>,
): string | null {
  if (!lane.enabled) return 'the lane is switched off';
  if (isParkedPcfCutoffLane(lane)) return 'a master cutoff lane parked at 0 plays as no lane';
  const destination = laneDestination(lane, ctx);
  if ('reason' in destination) return destination.reason;
  if (lane.source === 'rbs' && kept.has(keyOf(destination.trackIndex, destination.controllerId))) {
    return "the imported file's own knob moves are written instead";
  }
  // `mixGain` and a 303's `volume` both move the channel's level knob.
  if (open303ParamForLane(lane.parameter) === 'volume'
    && allLanes(source).some((other) => other.enabled && other.target === lane.target && other.parameter === 'mixGain' && other.points.length > 0)) {
    return 'the mixGain lane already moves that knob';
  }
  return sharedKnobReason(lane, destination, source, ctx);
}

const notExported = (lane: UnifiedAutomationLane, why: string) =>
  `Automation not exported: ${laneName(lane)} (${why}).`;

/** Every lane, as lost, for an export that writes no knob moves at all. */
export function allLanesLost(source: LaneExportSource, why: string): string[] {
  return [...new Set(
    allLanes(source)
      .filter((lane) => lane.points.length > 0 && !isImportedStepFlagLane(lane))
      .map((lane) => notExported(lane, why)),
  )];
}

/** The song's lanes as TRAK events, and a warning for each lane that is not in them. */
export function laneTrakEvents(source: LaneExportSource, ctx: LaneExportContext): LaneExportResult {
  const warnings = new Set<string>();
  const written: UnifiedAutomationLane[] = [];
  const kept = new Set((ctx.preserved ?? []).map((ev) => keyOf(ev.trackIndex, ev.controllerId)));
  for (const lane of allLanes(source)) {
    if (lane.points.length === 0 || isImportedStepFlagLane(lane)) continue;
    const why = lostReason(lane, source, ctx, kept);
    if (why) warnings.add(notExported(lane, why));
    else {
      written.push(lane);
      if (open303ParamForLane(lane.parameter) === 'drive') {
        warnings.add(`Automation: ${laneName(lane)} is written as ReBirth's distortion switch, on or off.`);
      }
    }
  }

  const stepCount = Math.max(1, source.stepCount);
  const bars = source.measureStepCounts ?? [];
  const totalSteps = bars.reduce((sum, rows) => sum + rows, 0);
  const halved = ctx.halve && stepCount === 32;
  const stepTicks = halved ? TICKS_PER_STEP / 2 : TICKS_PER_STEP;
  const stepsPerBar = TICKS_PER_BAR / stepTicks;

  // Only the lanes that have somewhere to go: the resolver's first-lane-wins
  // order is per parameter, so leaving the others out changes nothing.
  const playable = (lane: UnifiedAutomationLane) => !lostReason(lane, source, ctx, kept) && !isImportedStepFlagLane(lane);
  const arrangement = source.arrangement
    ? {
      ...source.arrangement,
      clips: source.arrangement.clips.map((clip) =>
        'lanes' in clip && clip.lanes ? { ...clip, lanes: clip.lanes.filter(playable) } : clip),
    }
    : undefined;
  const resolved = resolveLaneTimeline(source.lanes.filter(playable), {
    totalSteps,
    stepCount,
    songMode: true,
    arrangement,
  });

  const events: RbsTrakEvent[] = [];
  const heard = new Set<string>();
  const current = new Map<string, { trackIndex: number; controllerId: number; value: number }>();
  const emit = (absoluteTicks: number, trackIndex: number, controllerId: number, value: number) => {
    events.push({
      deltaTicks: 0,
      absoluteTicks,
      trackIndex,
      controllerId,
      value,
      eventKind: resolveTrakEventKind(trackIndex, controllerId),
    });
  };

  let g = 0;
  bars.forEach((rows, bar) => {
    for (let pos = 0; pos < rows; pos++, g++) {
      // Steps past ReBirth's 16 (32 halved) are not in the exported pattern.
      if (pos >= stepsPerBar) continue;
      const tick = bar * TICKS_PER_BAR + pos * stepTicks;
      const values = new Map<string, { trackIndex: number; controllerId: number; value: number }>();
      for (const { lane, value } of resolved[g] ?? []) {
        const destination = laneDestination(lane, ctx);
        if ('reason' in destination) continue;
        heard.add(laneName(lane));
        const { trackIndex, controllerId, byte } = destination;
        values.set(keyOf(trackIndex, controllerId), { trackIndex, controllerId, value: byte(value) });
      }
      for (const [key, next] of values) {
        if (current.get(key)?.value !== next.value) emit(tick, next.trackIndex, next.controllerId, next.value);
        current.set(key, next);
      }
      // A lane that stopped (a clip ended, another pattern's lane): back to the knob.
      for (const [key, was] of current) {
        if (values.has(key)) continue;
        const rest = ctx.restValue(was.trackIndex, was.controllerId);
        if (rest !== undefined && rest !== was.value) emit(tick, was.trackIndex, was.controllerId, rest);
        current.delete(key);
      }
    }
  });

  for (const lane of written) {
    if (!heard.has(laneName(lane))) {
      warnings.add(notExported(lane, 'it moves nothing inside the bars the file holds'));
    }
  }
  return { events, warnings: [...warnings] };
}

/** `events` with the lanes' moves in place of anything else on the same controllers. */
export function overlayLaneEvents(events: RbsTrakEvent[], laneEvents: readonly RbsTrakEvent[]): RbsTrakEvent[] {
  if (laneEvents.length === 0) return events;
  const driven = new Set(laneEvents.map((ev) => keyOf(ev.trackIndex, ev.controllerId)));
  return [...events.filter((ev) => !driven.has(keyOf(ev.trackIndex, ev.controllerId))), ...laneEvents];
}
