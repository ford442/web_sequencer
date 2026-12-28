/**
 * Hyphon automation lanes → ReBirth knob moves.
 *
 * The values are resolved by the same code live playback uses
 * (`resolveLaneTimeline`), step by step along the song, so a lane that repeats
 * every bar, a pattern-scoped lane and a clip lane each move the knob where
 * they move it in Hyphon. Every lane that ends up nowhere is returned with the
 * reason, for the export's warnings.
 */

import { resolveLaneTimeline, isParkedPcfCutoffLane } from '../../audio/automation/laneResolver';
import { isNoteFxParameter } from '../../sequencer/noteFx/params';
import type { UnifiedAutomationLane } from '../../types';
import type { Arrangement } from '../../types/song';
import { MIXER_DEFAULTS } from './rebirthFormat';
import { MIXER_TRAK_CONTROLLER, resolveHyphonLaneToTrak, resolveTrakEventKind, TB303_TRAK_CONTROLLER } from './trakControllers';
import type { RbsTrakEvent } from './types';
import { TICKS_PER_BAR, TICKS_PER_STEP } from './types';
import { laneTargetLabel } from './exportLabels';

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

/** Where a lane goes in the file, or why it goes nowhere. */
export function laneDestination(
  lane: Pick<UnifiedAutomationLane, 'target' | 'parameter'>,
  secondTb303: LaneExportContext['secondTb303'],
): { trackIndex: number; controllerId: number } | { reason: string } {
  const { target, parameter } = lane;
  if (isNoteFxParameter(parameter)) return { reason: 'ReBirth has no note effects' };
  if ((target === 'synthB' || target === 'bass2') && target !== secondTb303) {
    return { reason: 'ReBirth has two TB-303s and this part is not on one of them' };
  }
  const mapping = resolveHyphonLaneToTrak(target, parameter);
  if (!mapping) return { reason: 'ReBirth has no such knob' };
  if (mapping.trackIndex !== 0 && mapping.controllerId === TB303_TRAK_CONTROLLER.TUNE && mapping.trackIndex <= 2) {
    return { reason: "TB-303 TUNE is already used to fit the notes into ReBirth's range" };
  }
  return mapping;
}

/** The lanes written over one controller. */
const keyOf = (trackIndex: number, controllerId: number) => `${trackIndex}:${controllerId}`;

/** Every lane of the song, song lanes and clip lanes alike. */
function allLanes(source: LaneExportSource): UnifiedAutomationLane[] {
  const clipLanes = (source.arrangement?.clips ?? []).flatMap((clip) => ('lanes' in clip ? clip.lanes ?? [] : []));
  return [...source.lanes, ...clipLanes];
}

/** Warnings for a lane that has points but will not be written, or null when it can be. */
function lostReason(lane: UnifiedAutomationLane, ctx: LaneExportContext, kept: ReadonlySet<string>): string | null {
  if (!lane.enabled) return 'the lane is switched off';
  if (isParkedPcfCutoffLane(lane)) return 'a master cutoff lane parked at 0 plays as no lane';
  const destination = laneDestination(lane, ctx.secondTb303);
  if ('reason' in destination) return destination.reason;
  if (lane.source === 'rbs' && kept.has(keyOf(destination.trackIndex, destination.controllerId))) {
    return "the imported file's own knob moves are written instead";
  }
  return null;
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
    const why = lostReason(lane, ctx, kept);
    if (why) warnings.add(notExported(lane, why));
    else written.push(lane);
  }

  const stepCount = Math.max(1, source.stepCount);
  const bars = source.measureStepCounts ?? [];
  const totalSteps = bars.reduce((sum, rows) => sum + rows, 0);
  const halved = ctx.halve && stepCount === 32;
  const stepTicks = halved ? TICKS_PER_STEP / 2 : TICKS_PER_STEP;
  const stepsPerBar = TICKS_PER_BAR / stepTicks;

  // Only the lanes that have somewhere to go: the resolver's first-lane-wins
  // order is per parameter, so leaving the others out changes nothing.
  const playable = (lane: UnifiedAutomationLane) => !lostReason(lane, ctx, kept) && !isImportedStepFlagLane(lane);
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
        const destination = laneDestination(lane, ctx.secondTb303);
        if ('reason' in destination) continue;
        heard.add(laneName(lane));
        values.set(keyOf(destination.trackIndex, destination.controllerId), {
          ...destination,
          value: Math.max(0, Math.min(127, Math.round(value * 127))),
        });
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

/** The mixer track's value for a controller the MIXR chunk holds. */
export function mixerRestValue(controllerId: number): number | undefined {
  const first = MIXER_TRAK_CONTROLLER.TB303A_MIX_LEVEL;
  if (controllerId < first) return undefined;
  return [MIXER_DEFAULTS.level, MIXER_DEFAULTS.pan, 0, 0][(controllerId - first) % 6];
}
