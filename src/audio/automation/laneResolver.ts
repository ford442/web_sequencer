/**
 * Lane → value resolver shared by live playback and every offline render (#1384).
 *
 * Song automation lanes (`SavedSongData.automationLanes`) reach the engines
 * through two consumers: `AutomationScheduler` on the live `AudioContext`, and
 * the offline renderers (stems, AI preview, 303 freeze). Both resolve a lane's
 * value here, so the value a bounce renders on a step is the value the live
 * scheduler plays on it.
 *
 * Rules, in the order the live scheduler applied them before this module:
 *   - a lane plays when enabled, and in scope: `song`, or `pattern` with the
 *     playing pattern index (song mode: `measure % 8`, pattern mode: 0);
 *   - lanes are read at the *pattern* step (the wrapped step the clock posts),
 *     interpolated by `interpolateLaneAtStep` — except a `timeline: 'song'`
 *     lane, which Song Mode reads at the song position;
 *   - a point outside [0, 1] is rejected in dev and clamped otherwise;
 *   - on the linear player, the lanes of the clips sounding on a song step go
 *     ahead of the song lanes (`layerClipLanes`, #1494), so a clip lane wins
 *     the steps its clip covers;
 *   - a parameter lock of the part (`PartSequence.locks`) goes ahead of both
 *     for the length of its step (`LockLayer` in lockLanes.ts);
 *   - the song's modulators move whatever plays after all of that, or the knob
 *     where nothing does (`ModulationLayer` in ../modulation);
 *   - the first lane per `target:parameter` with a value wins that step;
 *   - note FX parameters are not scheduled (the step handler reads them).
 */

import type { AutomationTarget, UnifiedAutomationLane } from '../../types';
import { interpolateLaneAtStep } from '../../utils/knobAutomationCurve';
import { isNoteFxParameter } from '../../sequencer/noteFx/params';
import { MACRO_AUTOMATION_PARAMS } from '../../engines/MacroParams';
import { MIX_LANE_PARAMS } from '../mixer/mixParams';
import type { Arrangement } from '../../types/song';
import { layerClipLanes } from '../../arrangement/playback';

// ---------------------------------------------------------------------------
// Engine units
// ---------------------------------------------------------------------------

/**
 * Hz a `SynthParams.filterCutoff` knob maps to a full-scale 303 cutoff:
 * `Open303Manager.apply*Params` sends `filterCutoff / 8000` to the worklet.
 */
export const OPEN303_CUTOFF_FULL_SCALE_HZ = 8000;
/** Same for `filterResonance` (`filterResonance / 20`). */
export const OPEN303_RESONANCE_FULL_SCALE = 20;

/** The 303 voice param a lane parameter drives (`AutomationScheduler._apply303Param`). */
export type Open303LaneParam =
  | 'cutoff'
  | 'resonance'
  | 'decay'
  | 'envMod'
  | 'accent'
  | 'slide'
  | 'volume'
  | 'drive'
  | 'tuning'
  | 'abMix';

const OPEN303_LANE_PARAMS: Readonly<Record<string, Open303LaneParam>> = {
  filterCutoff: 'cutoff',
  cutoff: 'cutoff',
  tb303Acutoff: 'cutoff',
  tb303Bcutoff: 'cutoff',
  filterResonance: 'resonance',
  resonance: 'resonance',
  tb303Aresonance: 'resonance',
  tb303Bresonance: 'resonance',
  decay: 'decay',
  tb303Adecay: 'decay',
  tb303Bdecay: 'decay',
  envMod: 'envMod',
  accent: 'accent',
  slide: 'slide',
  volume: 'volume',
  drive: 'drive',
  // TRAK TUNE controller (rbs.h tb303_event_t 0x02) → OPEN303_TUNING.
  tune: 'tuning',
  // Live high-fid A/B blend (Phase L2): 0 = stock Open303, 1 = high-fid.
  abMix: 'abMix',
};

/** The 303 param `parameter` drives on a `synthA` / `synthB` / `bass2` lane, or null. */
export function open303ParamForLane(parameter: string): Open303LaneParam | null {
  return Object.prototype.hasOwnProperty.call(OPEN303_LANE_PARAMS, parameter)
    ? OPEN303_LANE_PARAMS[parameter]
    : null;
}

/** Lane targets the live scheduler routes to a 303 voice. */
export const OPEN303_LANE_TARGETS = ['synthA', 'synthB', 'bass2'] as const;
export type Open303LaneTarget = (typeof OPEN303_LANE_TARGETS)[number];

export function isOpen303LaneTarget(target: AutomationTarget): target is Open303LaneTarget {
  return target === 'synthA' || target === 'synthB' || target === 'bass2';
}

/** Prophecy formant params the scheduler sends to a `synthA` / `synthB` Prophecy part. */
export const PROPHECY_LANE_PARAMS: ReadonlySet<string> = new Set(['vowel', 'portamento', 'formantShift']);

/** Master lanes the scheduler sends to `PcfEffect`. */
export const PCF_LANE_PARAMS: ReadonlySet<string> = new Set(['pcfCutoff', 'pcfResonance', 'pcfEnvAmount']);

/**
 * Normalised MIDI → Hz on the PCF worklet's curve: `20 × 1000^normMidi`
 * (0 → 20 Hz, 1 → 20 kHz). Worklet scope cannot import, so the processor
 * carries its own copy (`midiToHz`).
 */
export function pcfMidiNormToHz(normMidi: number): number {
  return 20 * Math.pow(1000, normMidi);
}

/**
 * A master `pcfCutoff` lane whose every point is 0: a lane parked at the
 * bottom, not a sweep. Played, it would be a 20 Hz low-pass of the whole mix
 * (`pcfMidiNormToHz(0)`), and the master meters would not show it (they tap
 * `masterGain`, upstream of the PCF). So it plays as no lane: the scheduler,
 * the offline timeline and the lane watcher all skip it, and the master PCF
 * stays on its own settings. A lane that only touches 0 on the way through a
 * sweep is automation and plays as written. See docs/audio-engine/master-pcf.md.
 */
export function isParkedPcfCutoffLane(
  lane: Pick<UnifiedAutomationLane, 'target' | 'parameter'> & { points?: ReadonlyArray<{ value: number }> },
): boolean {
  if (lane.target !== 'master' || lane.parameter !== 'pcfCutoff') return false;
  const points = lane.points;
  return !!points && points.length > 0 && points.every((p) => p.value <= 0);
}

/** One PCF automation override, in the units `PcfEffect` / the worklet take. */
export interface PcfLaneOverride {
  cutoffHz?: number;
  resonanceMidi?: number;
  envAmountNorm?: number;
}

/**
 * The override a master PCF lane value sets — the one conversion the live
 * scheduler and the offline renders share. `null` for a non-PCF parameter.
 */
export function pcfLaneOverride(parameter: string, value: number): PcfLaneOverride | null {
  const v = value < 0 ? 0 : value > 1 ? 1 : value;
  switch (parameter) {
    case 'pcfCutoff':
      return { cutoffHz: pcfMidiNormToHz(v) };
    case 'pcfResonance':
      return { resonanceMidi: v * 127 };
    case 'pcfEnvAmount':
      return { envAmountNorm: v };
    default:
      return null;
  }
}

/** What the scheduler dispatches for one lane target. */
export interface RoutedAutomationTarget {
  /** `parameter` values `AutomationScheduler._scheduleParam` has a case for. */
  readonly parameters: readonly string[];
  /**
   * Set when the scheduler has the case but the app never attaches the engine
   * it sends to: the lane still does not play, and this says why.
   */
  readonly unattached?: string;
}

const OPEN303_PARAMETERS = Object.keys(OPEN303_LANE_PARAMS);

/**
 * The one table of which `target.parameter` lanes reach an engine on live
 * playback: every `AutomationScheduler._scheduleParam` dispatch case, by target.
 * `laneDispatchGap` (so the AI song importer's warnings) reads it, and
 * `AutomationScheduler.test.ts` asserts the scheduler dispatches each entry, so
 * the table and the `switch` cannot drift apart unnoticed. A target that is not
 * a key here is routed nowhere.
 *
 * Not listed: `wam` (parameter is `slotId/paramId`, any slot a host has
 * mounted) and note FX parameters (`noteFx.*`; the step handler reads them).
 * `isNoteFxParameter` and `wam` are handled in {@link laneDispatchGap}.
 */
export const ROUTED_AUTOMATION: Readonly<Partial<Record<AutomationTarget, RoutedAutomationTarget>>> = {
  synthA: { parameters: [...OPEN303_PARAMETERS, ...PROPHECY_LANE_PARAMS, ...MACRO_AUTOMATION_PARAMS, ...MIX_LANE_PARAMS] },
  synthB: { parameters: [...OPEN303_PARAMETERS, ...PROPHECY_LANE_PARAMS, ...MACRO_AUTOMATION_PARAMS, ...MIX_LANE_PARAMS] },
  bass2: { parameters: [...OPEN303_PARAMETERS, ...MIX_LANE_PARAMS] },
  // The mixer's channel strips (#1796).
  kick: { parameters: MIX_LANE_PARAMS },
  snare: { parameters: MIX_LANE_PARAMS },
  closedHat: { parameters: MIX_LANE_PARAMS },
  openHat: { parameters: MIX_LANE_PARAMS },
  sampler: { parameters: MIX_LANE_PARAMS },
  // The engine builds the master PCF (`masterPcf` patch-bay node) at start.
  master: { parameters: [...PCF_LANE_PARAMS] },
};

/**
 * Why live playback never plays a `target.parameter` lane, or null when it
 * does: the {@link ROUTED_AUTOMATION} entries, plus `wam` and note FX
 * parameters (the step handler reads those). A lane with a gap is stored,
 * saved and drawn, but nothing hears it.
 */
export function laneDispatchGap(target: AutomationTarget, parameter: string): string | null {
  if (isNoteFxParameter(parameter) || target === 'wam') return null;
  const routed = ROUTED_AUTOMATION[target];
  if (!routed) return `the scheduler routes no ${target} lanes`;
  if (!routed.parameters.includes(parameter)) return `the scheduler has no ${target} case for "${parameter}"`;
  return routed.unattached ?? null;
}

// ---------------------------------------------------------------------------
// Lane values
// ---------------------------------------------------------------------------

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/** Whether `lane` plays while pattern `patternIndex` is playing. */
export function isLaneActive(lane: UnifiedAutomationLane, patternIndex: number): boolean {
  if (!lane.enabled) return false;
  return lane.scope !== 'pattern' || lane.patternIndex === patternIndex;
}

/**
 * Dev-only guard for the lane value invariant: every `AutomationLanePoint.value`
 * is normalised to [0, 1] (see `AutomationLanePoint` in types.ts).  A lane that
 * stores raw engine units (Hz, 0–127 MIDI …) would be silently clamped to the
 * parameter maximum, so reject the point instead of playing a wrong value.
 *
 * @returns `true` when the value may be played.
 */
export function assertNormalizedLaneValue(
  lane: UnifiedAutomationLane,
  step: number,
  value: number,
): boolean {
  if (!import.meta.env.DEV) return true;
  if (Number.isFinite(value) && value >= 0 && value <= 1) return true;
  console.error(
    `[AutomationScheduler] Lane "${lane.name}" (${lane.target}.${lane.parameter}, ` +
    `source=${lane.source}) has a non-normalised point value ${value} at step ${step}. ` +
    'AutomationPoint.value must be in [0, 1]; originalRange is display metadata only. ' +
    'Point rejected.',
  );
  return false;
}

/**
 * The step `lane` is read at: the song position for a song-timeline lane
 * while Song Mode supplies one, else the pattern step.
 */
export function laneReadStep(
  lane: Pick<UnifiedAutomationLane, 'timeline'>,
  step: number,
  songStep: number | undefined,
): number {
  return lane.timeline === 'song' && songStep !== undefined ? songStep : step;
}

/**
 * A lane's normalised value at a (pattern) step, or null when it has none.
 * `originalRange` is display metadata and is deliberately NOT applied.
 */
export function resolveLaneValue(lane: UnifiedAutomationLane, step: number): number | null {
  const value = interpolateLaneAtStep(lane, step);
  if (value === null || !Number.isFinite(value)) return null;
  if (!assertNormalizedLaneValue(lane, step, value)) return null;
  return clamp01(value);
}

/** A value `at` (0–1) of the way through a step. */
export interface ModPoint {
  at: number;
  value: number;
}

export interface ResolvedLaneValue {
  lane: UnifiedAutomationLane;
  /** What the step starts with. */
  value: number;
  /** A modulated parameter's values through the step, the first at 0 (`ModulationLayer`). */
  points?: readonly ModPoint[];
  /** A modulator has just let go of the parameter: `value` is where it returns to. */
  released?: true;
}

/**
 * What plays on `step` from already-active lanes: the first lane per
 * `target:parameter` that has a value, in lane order. This is the list
 * `AutomationScheduler.scheduleFromLanes` schedules.
 */
export function resolveLaneValuesAtStep(
  lanes: readonly UnifiedAutomationLane[],
  step: number,
  songStep?: number,
): ResolvedLaneValue[] {
  const out: ResolvedLaneValue[] = [];
  const seen = new Set<string>();
  for (const lane of lanes) {
    if (!lane.enabled) continue;
    // Note FX parameters shape which notes are generated; the step handler
    // reads them when it builds a pass (#1345). Nothing here could play them.
    if (isNoteFxParameter(lane.parameter)) continue;
    // A master cutoff lane parked at 0 would mute the mix; it plays as no lane.
    if (isParkedPcfCutoffLane(lane)) continue;
    const key = `${lane.target}:${lane.parameter}`;
    if (seen.has(key)) continue;
    const value = resolveLaneValue(lane, laneReadStep(lane, step, songStep));
    if (value === null) continue;
    seen.add(key);
    out.push({ lane, value });
  }
  return out;
}

/**
 * The value one parameter plays at `step`: the first active lane with a value.
 * Used by the live step handler for per-note overrides.
 */
export function resolveParamAtStep(
  lanes: readonly UnifiedAutomationLane[],
  step: number,
  patternIndex: number,
  songStep?: number,
): number | null {
  for (const lane of lanes) {
    if (!isLaneActive(lane, patternIndex)) continue;
    const value = resolveLaneValue(lane, laneReadStep(lane, step, songStep));
    if (value !== null) return value;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Offline timeline
// ---------------------------------------------------------------------------

/** How an offline render's flat step axis maps onto what the live clock posts. */
export interface LaneTimeline {
  /** Steps in total. */
  totalSteps: number;
  /** Song pattern length: the clock wraps here and the measure advances. */
  stepCount: number;
  /** Song mode: pattern-scoped lanes follow `measure % 8`; otherwise pattern 0. */
  songMode: boolean;
  /**
   * Song mode on the linear player: global step `g` is song step `g`, and the
   * lanes of the clips sounding there are layered over the song lanes (#1494),
   * exactly as the live step handler layers them.
   */
  arrangement?: Arrangement;
  /**
   * Starts a pass over the parameter locks of the parts being rendered
   * (`withLocks` in lockLanes.ts sets it): the returned function puts each
   * step's locks ahead of its lanes, called once per step in order.
   */
  lockLayer?: () => (
    lanes: readonly UnifiedAutomationLane[],
    globalStep: number,
    step: number,
    songStep: number | undefined,
  ) => readonly UnifiedAutomationLane[];
  /**
   * Starts a pass of the song's modulators (`withModulation` sets it, and only
   * when one moves something): called once per step in order, on what
   * the step's lanes and locks resolved to.
   */
  modLayer?: () => (entries: ResolvedLaneValue[], globalStep: number, step: number) => ResolvedLaneValue[];
}

/** The pattern step and pattern index the live clock plays at `globalStep`. */
export function lanePositionAt(
  globalStep: number,
  timeline: Pick<LaneTimeline, 'stepCount' | 'songMode'>,
): { step: number; patternIndex: number } {
  const stepCount = Math.max(1, Math.floor(timeline.stepCount));
  const measure = Math.floor(globalStep / stepCount);
  return {
    step: globalStep - measure * stepCount,
    patternIndex: timeline.songMode ? measure % 8 : 0,
  };
}

/**
 * Resolve every lane on an offline timeline: entry `g` is what the live
 * scheduler would play on global step `g` (empty when nothing plays).
 */
export function resolveLaneTimeline(
  lanes: readonly UnifiedAutomationLane[],
  timeline: LaneTimeline,
): ResolvedLaneValue[][] {
  const out: ResolvedLaneValue[][] = [];
  const hasClipLanes = timeline.songMode && !!timeline.arrangement?.clips.some((c) => c.kind !== 'audio' && c.lanes?.length);
  const lockStep = timeline.lockLayer?.();
  const modStep = timeline.modLayer?.();
  if (lanes.length === 0 && !hasClipLanes && !lockStep && !modStep) {
    for (let g = 0; g < timeline.totalSteps; g++) out.push([]);
    return out;
  }
  const activeByPattern = new Map<number, UnifiedAutomationLane[]>();
  for (let g = 0; g < timeline.totalSteps; g++) {
    const { step, patternIndex } = lanePositionAt(g, timeline);
    let active = activeByPattern.get(patternIndex);
    if (!active) {
      active = lanes.filter((lane) => isLaneActive(lane, patternIndex));
      activeByPattern.set(patternIndex, active);
    }
    const songStep = timeline.songMode ? g : undefined;
    const layered = timeline.songMode ? layerClipLanes(active, timeline.arrangement, g) : active;
    const values = resolveLaneValuesAtStep(lockStep ? lockStep(layered, g, step, songStep) : layered, step, songStep);
    out.push(modStep ? modStep(values, g, step) : values);
  }
  return out;
}

/**
 * Per-step 303 params for one voice: entry `g` holds the params the scheduler
 * would set on global step `g`, keyed by {@link Open303LaneParam}. A step with
 * nothing to set is `undefined`. Aliases (`cutoff` / `filterCutoff`) land on
 * the same param; the later lane wins, as its message reaches the worklet last.
 */
export function resolveOpen303ParamSteps(
  resolved: readonly ResolvedLaneValue[][],
  target: Open303LaneTarget,
): Array<Partial<Record<Open303LaneParam, number>> | undefined> {
  return resolved.map((entries) => {
    let params: Partial<Record<Open303LaneParam, number>> | undefined;
    for (const { lane, value } of entries) {
      if (lane.target !== target) continue;
      const param = open303ParamForLane(lane.parameter);
      if (!param) continue;
      (params ??= {})[param] = value;
    }
    return params;
  });
}
