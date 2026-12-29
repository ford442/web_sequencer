/**
 * Song automation lanes for offline renders (#1384).
 *
 * Lanes resolve through `laneResolver` — the resolver the live scheduler uses —
 * onto the render's flat step axis, then into what each offline renderer
 * takes:
 *
 * - **303 freeze / export** (`render303FreezeOffline`): per-step
 *   `Offline303Params` for `Offline303PatternData.paramSteps`. The values are
 *   the normalised ones the live scheduler sends the worklet.
 * - **Pattern renderer** (stems, AI preview): per-step filter cutoff,
 *   resonance and (303) decay in `SynthParams` units, scaled like live
 *   playback scales them.
 *
 * - **Master PCF** (`compileOfflineGraph` option `masterPcf`): the master
 *   `pcfCutoff` / `pcfResonance` / `pcfEnvAmount` lanes as timed overrides for
 *   the offline `masterPcf` node — the live patch's post-pan PCF stage. Only a
 *   render that bounces through the master chain plays them.
 *
 * Whatever a renderer cannot play is listed in the report rather than dropped.
 * Only the routed targets are reported: `synthA` / `synthB` / `bass2` and the
 * PCF trio on `master`. Unrouted targets are #1387's.
 */

import type { Bass2Params, MacroSynthParams, PartSequence, SynthParams, UnifiedAutomationLane } from '../../types';
import { isLockLane, withLocks, type OfflineLockPart } from '../automation/lockLanes';
import {
  OPEN303_CUTOFF_FULL_SCALE_HZ,
  OPEN303_RESONANCE_FULL_SCALE,
  PROPHECY_LANE_PARAMS,
  isOpen303LaneTarget,
  open303ParamForLane,
  pcfLaneOverride,
  resolveLaneTimeline,
  resolveOpen303ParamSteps,
  type LaneTimeline,
  type ModPoint,
  type Open303LaneParam,
  type Open303LaneTarget,
  type ResolvedLaneValue,
} from '../automation/laneResolver';
import type { Offline303ParamPoint, Offline303Params } from './OfflineOpen303Engine';
import type { StepTiming } from '../../arrangement/stepTiming';
import type { PcfTimelineEvent } from '../../engines/PcfEffect';
import { MACRO_AUTOMATION_TARGETS, isMacroAutomationParam, macroControlValue, macroEngineForWaveform } from '../../engines/MacroParams';

/**
 * Cutoff Hz a full-scale per-note override reaches on a non-303 voice.
 * `playSynth` (`resolveEffectiveParams`) scales every synth lane with the
 * CUTOFF knob's full scale, 8000 Hz (`useSynthParamHandlers`: `val × 8000`),
 * so a lane at 0.4 lands where the knob does at 0.4 — on the oscillator voices
 * (rust / cpp / dwgs / Web Audio) exactly as on the 303.
 */
export const SYNTH_NOTE_CUTOFF_FULL_SCALE_HZ = OPEN303_CUTOFF_FULL_SCALE_HZ;
/** Resonance a full-scale per-note override reaches (`playSynth`: `value × 20`). */
export const SYNTH_NOTE_RESONANCE_FULL_SCALE = OPEN303_RESONANCE_FULL_SCALE;

const PCF_PARAMETERS = new Set(['pcfCutoff', 'pcfResonance', 'pcfEnvAmount']);

export interface OfflineAutomationSkip {
  /** `target.parameter`. */
  lane: string;
  reason: string;
}

/** What an offline render did with the song's automation lanes. */
export interface OfflineAutomationReport {
  /** `target.parameter` of every lane the render plays. */
  applied: string[];
  /** Lanes on routed targets the render could not play, and why. */
  notRendered: OfflineAutomationSkip[];
}

export const EMPTY_AUTOMATION_REPORT: OfflineAutomationReport = { applied: [], notRendered: [] };

/** Lanes that play somewhere on the timeline, one entry per `target.parameter`. */
function playedLanes(resolved: readonly ResolvedLaneValue[][]): UnifiedAutomationLane[] {
  const seen = new Map<string, UnifiedAutomationLane>();
  for (const entries of resolved) {
    for (const { lane } of entries) {
      const key = `${lane.target}.${lane.parameter}`;
      if (!seen.has(key)) seen.set(key, lane);
    }
  }
  return [...seen.values()];
}

function laneKey(lane: UnifiedAutomationLane): string {
  return `${lane.target}.${lane.parameter}`;
}

/** A resolved value through its step: a modulated parameter's points, or the one value the step has. */
export function stepPoints({ value, points }: ResolvedLaneValue): readonly ModPoint[] {
  return points ?? [{ at: 0, value }];
}

/**
 * Move the master PCF lanes of a report from `applied` to `notRendered` — for
 * a master-chain bounce whose PCF did not run after all.
 */
export function withMasterPcfNotRendered(report: OfflineAutomationReport, reason: string): OfflineAutomationReport {
  const isPcf = (key: string) => key.startsWith('master.') && PCF_PARAMETERS.has(key.slice('master.'.length));
  const moved = report.applied.filter(isPcf);
  if (moved.length === 0) return report;
  return {
    applied: report.applied.filter((key) => !isPcf(key)),
    notRendered: [...report.notRendered, ...moved.map((lane) => ({ lane, reason }))].sort((a, b) => a.lane.localeCompare(b.lane)),
  };
}

function finishReport(applied: Set<string>, skips: Map<string, string>): OfflineAutomationReport {
  return {
    applied: [...applied].sort(),
    notRendered: [...skips].map(([lane, reason]) => ({ lane, reason })).sort((a, b) => a.lane.localeCompare(b.lane)),
  };
}

/** Why a render without the master chain does not play the master PCF lanes. */
export const PCF_DRY_MASTER_SKIP_REASON =
  'the master PCF is a master-chain stage; this render does not bounce through the master chain (export the master stem through the live patch to hear it)';

/** Why a master-chain bounce did not play them: the offline PCF worklet failed to load. */
export const PCF_UNAVAILABLE_SKIP_REASON =
  'the offline master PCF did not run (its worklet failed to load, or the patch has no PCF stage), so the master chain bridged past it';

/**
 * Master PCF lanes as timed overrides for the offline PCF: one event per step
 * where a lane plays, at `startTime + timing.at(g)` — the same step values,
 * and the same unit conversion, the live scheduler sends `PcfEffect`. A
 * modulated parameter has one per point, at its place inside the step.
 */
export function resolveMasterPcfTimeline(
  lanes: readonly UnifiedAutomationLane[],
  timeline: LaneTimeline,
  timing: Pick<StepTiming, 'at'>,
  startTime = 0,
): PcfTimelineEvent[] {
  if (!timeline.modLayer && !lanes.some((l) => l.target === 'master' && PCF_PARAMETERS.has(l.parameter))
    && !timeline.arrangement?.clips.some((c) => c.kind !== 'audio' && c.lanes?.some((l) => l.target === 'master'))) {
    return [];
  }
  const resolved = resolveLaneTimeline(lanes, timeline);
  const events: PcfTimelineEvent[] = [];
  const last: Record<string, number | undefined> = {};
  resolved.forEach((entries, g) => {
    const inStep = new Map<number, PcfTimelineEvent>();
    for (const entry of entries) {
      if (entry.lane.target !== 'master') continue;
      for (const { at, value } of stepPoints(entry)) {
        const override = pcfLaneOverride(entry.lane.parameter, value);
        if (!override) continue;
        for (const [key, v] of Object.entries(override) as Array<[keyof typeof override, number]>) {
          if (last[key] === v) continue;
          last[key] = v;
          const event = inStep.get(at) ?? { time: startTime + timing.at(g + at) };
          event[key] = v;
          inStep.set(at, event);
        }
      }
    }
    events.push(...[...inStep.values()].sort((a, b) => a.time - b.time));
  });
  return events;
}

/** Knobs beyond the lane params that a lock carries into a note of the generic synth. */
const SYNTH_NOTE_LOCKS: ReadonlySet<string> = new Set(['attack', 'sustain', 'release', 'pitch']);
const isMacroNoteLock = (param: string): boolean => isMacroAutomationParam(param) || param === 'pitch';

/** Report the locks no lane stands for: those the notes render with, and those the renderer has no stage for. */
function reportLocks(
  { target, sequence }: OfflineLockPart,
  rendered: (param: string) => boolean,
  applied: Set<string>,
  skips: Map<string, string>,
): void {
  for (const param of Object.keys(sequence.locks ?? {})) {
    if (open303ParamForLane(param)) continue; // scheduled: reported with the lanes
    if (rendered(param)) applied.add(`${target}.${param}`);
    else skips.set(`${target}.${param}`, `the offline ${target} voice has no ${param} stage (it does not play the knob value either)`);
  }
}

// ---------------------------------------------------------------------------
// 303 freeze / export
// ---------------------------------------------------------------------------

/** `Offline303Params` field each 303 lane param drives; missing ones the offline engines lack. */
const OFFLINE_303_FIELDS: Partial<Record<Open303LaneParam, keyof Offline303Params>> = {
  cutoff: 'cutoff',
  resonance: 'resonance',
  decay: 'decay',
  envMod: 'envMod',
  accent: 'accent',
  volume: 'volume',
};

const OFFLINE_303_SKIP_REASON: Partial<Record<Open303LaneParam, string>> = {
  drive: 'the offline 303 engines have no drive stage (live: the patch strip\'s waveshaper send)',
  tuning: 'the offline 303 engines take no tuning param',
  abMix: 'the live high-fid A/B blend has no offline counterpart (freeze renders one side)',
  slide: 'slide comes from the steps; the live slide lane is a no-op too',
};

export interface Offline303Automation {
  /** For `Offline303PatternData.paramSteps`; undefined when nothing plays. */
  paramSteps: Array<Partial<Offline303Params> | undefined> | undefined;
  /**
   * With `stripDrive`: the drive lane per step (0–1), for the voice strip's
   * drive send the caller applies after the engine (`applyOpen303StripDrive`).
   * Undefined when no drive lane plays.
   */
  driveSteps?: Array<number | undefined>;
  /** For `Offline303PatternData.paramPoints`: what the modulators do inside the steps. */
  paramPoints?: Offline303ParamPoint[];
  /** With `stripDrive`: the same for the drive send. */
  drivePoints?: Array<{ step: number; amount: number }>;
  report: OfflineAutomationReport;
}

export interface Offline303AutomationOptions {
  /**
   * The caller applies the live voice strip's drive send (`stemExport303.ts`):
   * resolve drive lanes into `driveSteps` and report them as played.
   */
  stripDrive?: boolean;
  /** The part's patch and steps: its parameter locks then play over the lanes. */
  part?: Omit<OfflineLockPart, 'target'>;
}

/** The live scheduler clamps every 303 lane value to 0–1 (`AutomationScheduler._apply303Param`). */
function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/**
 * Per-step `Offline303Params` for one 303 voice, on a timeline whose step `g`
 * is pattern step `g` of the offline job.
 */
export function resolveOffline303Automation(
  lanes: readonly UnifiedAutomationLane[],
  timeline: LaneTimeline,
  target: Open303LaneTarget,
  options: Offline303AutomationOptions = {},
): Offline303Automation {
  const part = options.part ? { ...options.part, target } : undefined;
  const resolved = resolveLaneTimeline(lanes.filter((l) => l.target === target), part ? withLocks(timeline, [part]) : timeline);
  const applied = new Set<string>();
  const skips = new Map<string, string>();
  if (part) reportLocks(part, (param) => param === 'pitch', applied, skips);
  for (const lane of playedLanes(resolved)) {
    const param = lane.target === target ? open303ParamForLane(lane.parameter) : null;
    if (!param) continue;
    if (OFFLINE_303_FIELDS[param] || (param === 'drive' && options.stripDrive)) applied.add(laneKey(lane));
    else skips.set(laneKey(lane), OFFLINE_303_SKIP_REASON[param] ?? 'not modelled offline');
  }

  let any = false;
  let anyDrive = false;
  const perStep = resolveOpen303ParamSteps(resolved, target);
  const paramSteps = perStep.map((params) => {
    if (!params) return undefined;
    let out: Partial<Offline303Params> | undefined;
    for (const [param, value] of Object.entries(params) as Array<[Open303LaneParam, number]>) {
      const field = OFFLINE_303_FIELDS[param];
      if (field) (out ??= {})[field] = clamp01(value);
    }
    if (out) any = true;
    return out;
  });
  const driveSteps = options.stripDrive
    ? perStep.map((params) => {
      const value = params?.drive;
      if (value === undefined) return undefined;
      anyDrive = true;
      return clamp01(value);
    })
    : undefined;
  const paramPoints: Offline303ParamPoint[] = [];
  const drivePoints: Array<{ step: number; amount: number }> = [];
  resolved.forEach((entries, g) => {
    for (const { lane, points } of entries) {
      const param = lane.target === target && points ? open303ParamForLane(lane.parameter) : null;
      if (!param) continue;
      const field = OFFLINE_303_FIELDS[param];
      // The first point is the step's own value, in `paramSteps`.
      for (const { at, value } of points!.slice(1)) {
        if (field) paramPoints.push({ step: g + at, params: { [field]: value } });
        else if (param === 'drive' && options.stripDrive) drivePoints.push({ step: g + at, amount: value });
      }
    }
  });
  return {
    paramSteps: any ? paramSteps : undefined,
    ...(anyDrive ? { driveSteps } : {}),
    ...(paramPoints.length > 0 ? { paramPoints: paramPoints.sort((a, b) => a.step - b.step) } : {}),
    ...(drivePoints.length > 0 ? { drivePoints } : {}),
    report: finishReport(applied, skips),
  };
}

// ---------------------------------------------------------------------------
// Pattern renderer (stems, AI preview)
// ---------------------------------------------------------------------------

/**
 * Filter automation for `renderSynthPattern`, per global step in `SynthParams`
 * units (`filterCutoff` Hz, `filterResonance` Q). `null`: the lane plays
 * nothing there, so the knob value stands.
 */
export interface PatternAutomation {
  filterCutoff?: ReadonlyArray<number | null>;
  filterResonance?: ReadonlyArray<number | null>;
  /**
   * 303 voices only: the envelope decay (the 303 knob's 0–1, which is what
   * the stem renderer's envelope reads). Taken at each note's start.
   */
  decay?: ReadonlyArray<number | null>;
  /**
   * `true` for a 303 voice: the scheduler sets the param on every step, so it
   * moves inside a held note. `false`: a note keeps the value it started with,
   * as the step handler's per-note override does.
   */
  perStep: boolean;
  /** `perStep` voices: what the modulators do inside each step, in time order. */
  filterPoints?: ReadonlyArray<readonly FilterPoint[] | undefined>;
  /** Macro voices: their modulated knobs through each step, in time order. */
  macroPoints?: ReadonlyArray<readonly MacroPoint[] | undefined>;
}

/** Filter settings, in `SynthParams` units, `at` (0–1) of the way through a step. */
interface FilterPoint {
  at: number;
  filterCutoff?: number;
  filterResonance?: number;
}

interface MacroPoint {
  at: number;
  macro: MacroSynthParams;
}

export interface SynthLaneVoice {
  target: Open303LaneTarget;
  /** The track's waveform as the user set it (`bass2` is always a 303). */
  waveform: string;
  /** With both, the part's parameter locks play over the lanes (`withLocks`). */
  patch?: SynthParams | Bass2Params;
  sequence?: PartSequence;
}

export interface SynthLaneAutomation {
  byTarget: Partial<Record<Open303LaneTarget, PatternAutomation>>;
  report: OfflineAutomationReport;
}

/** The modulated parameters of `target` on one step that `convert` takes, merged where they change together. */
function pointsByPlace<T extends object>(
  entries: readonly ResolvedLaneValue[],
  target: Open303LaneTarget,
  convert: (lane: UnifiedAutomationLane, value: number) => T | null,
  merge: (a: T, b: T) => T,
): Array<T & { at: number }> | undefined {
  const byPlace = new Map<number, T>();
  for (const { lane, points } of entries) {
    if (lane.target !== target || !points) continue;
    for (const { at, value } of points) {
      const next = convert(lane, value);
      if (!next) break;
      const there = byPlace.get(at);
      byPlace.set(at, there ? merge(there, next) : next);
    }
  }
  if (byPlace.size === 0) return undefined;
  return [...byPlace].map(([at, values]) => ({ ...values, at })).sort((a, b) => a.at - b.at);
}

function macroPointsOf(entries: readonly ResolvedLaneValue[], target: Open303LaneTarget): MacroPoint[] | undefined {
  return pointsByPlace(entries, target, (lane, value) => (isMacroAutomationParam(lane.parameter)
    ? { macro: { [MACRO_AUTOMATION_TARGETS[lane.parameter].field]: macroControlValue(lane.parameter, value) } as MacroSynthParams }
    : null), (a, b) => ({ macro: { ...a.macro, ...b.macro } }));
}

function is303Voice(voice: SynthLaneVoice): boolean {
  return voice.target === 'bass2' || voice.waveform === '303-saw' || voice.waveform === '303-sqr';
}

const PATTERN_FIELDS: Partial<Record<Open303LaneParam, 'filterCutoff' | 'filterResonance' | 'decay'>> = {
  cutoff: 'filterCutoff',
  resonance: 'filterResonance',
  decay: 'decay',
};

export interface SynthLaneAutomationOptions {
  /**
   * Whether the render bounces through the master chain and so plays the
   * master PCF lanes (`resolveMasterPcfTimeline`). Default: it does not, and
   * they are reported as not rendered.
   */
  masterPcf?: boolean;
}

/**
 * Resolve lanes for the pattern renderer's synth voices, and report every
 * routed lane it cannot play (master PCF on a dry render, params the renderer
 * has no stage for, macro voices).
 */
export function resolveSynthLaneAutomation(
  lanes: readonly UnifiedAutomationLane[],
  timeline: LaneTimeline,
  voices: readonly SynthLaneVoice[],
  options: SynthLaneAutomationOptions = {},
): SynthLaneAutomation {
  const lockParts = voices.flatMap(({ target, patch, sequence }) => (patch && sequence ? [{ target, patch, sequence }] : []));
  const resolved = resolveLaneTimeline(lanes, withLocks(timeline, lockParts));
  const applied = new Set<string>();
  const skips = new Map<string, string>();
  const voiceFor = new Map(voices.map((v) => [v.target, v]));
  const modulated = new Set(resolved.flatMap((entries) => entries.filter((e) => e.points).map((e) => laneKey(e.lane))));

  for (const lane of playedLanes(resolved)) {
    if (lane.target === 'master' && PCF_PARAMETERS.has(lane.parameter)) {
      if (options.masterPcf) applied.add(laneKey(lane));
      else skips.set(laneKey(lane), PCF_DRY_MASTER_SKIP_REASON);
      continue;
    }
    if (!isOpen303LaneTarget(lane.target)) continue;
    const voice = voiceFor.get(lane.target);
    if (!voice) continue;
    if (modulated.has(laneKey(lane))) {
      if (isMacroAutomationParam(lane.parameter) && macroEngineForWaveform(voice.waveform)) applied.add(laneKey(lane));
      if (PROPHECY_LANE_PARAMS.has(lane.parameter)) skips.set(laneKey(lane), 'the offline renders have no Prophecy voice');
    }
    const param = open303ParamForLane(lane.parameter);
    if (!param) continue;
    if (isLockLane(lane) && param === (macroEngineForWaveform(voice.waveform) ? 'volume' : 'decay')) {
      applied.add(laneKey(lane)); // each note renders with its step's locked patch
      continue;
    }
    if (macroEngineForWaveform(voice.waveform)) {
      skips.set(laneKey(lane), 'macro voices render offline without filter automation');
    } else if (param === 'decay' && !is303Voice(voice)) {
      skips.set(laneKey(lane), 'decay lanes drive the 303 voice only; this track is not on a 303 waveform');
    } else if (PATTERN_FIELDS[param]) {
      applied.add(laneKey(lane));
    } else {
      skips.set(laneKey(lane), `the stem renderer has no ${param} stage (it does not play the knob value either)`);
    }
  }

  for (const part of lockParts) {
    const macro = macroEngineForWaveform(voiceFor.get(part.target)?.waveform ?? '') !== undefined;
    reportLocks(part, macro ? isMacroNoteLock : (param) => SYNTH_NOTE_LOCKS.has(param), applied, skips);
  }

  const byTarget: SynthLaneAutomation['byTarget'] = {};
  for (const voice of voices) {
    if (macroEngineForWaveform(voice.waveform)) {
      const macroPoints = resolved.map((entries) => macroPointsOf(entries, voice.target));
      if (macroPoints.some(Boolean)) byTarget[voice.target] = { perStep: false, macroPoints };
      continue;
    }
    const perStep = is303Voice(voice);
    const cutoffScale = perStep ? OPEN303_CUTOFF_FULL_SCALE_HZ : SYNTH_NOTE_CUTOFF_FULL_SCALE_HZ;
    const resonanceScale = perStep ? OPEN303_RESONANCE_FULL_SCALE : SYNTH_NOTE_RESONANCE_FULL_SCALE;
    const steps = resolveOpen303ParamSteps(resolved, voice.target);
    // Floor at 20 Hz like playSynth: a biquad at 0 Hz is silence, not a closed 303 filter.
    const cutoff = steps.map((p) => (p?.cutoff !== undefined ? Math.max(20, p.cutoff * cutoffScale) : null));
    const resonance = steps.map((p) => (p?.resonance !== undefined ? p.resonance * resonanceScale : null));
    const decay = perStep ? steps.map((p) => p?.decay ?? null) : [];
    const has = (values: Array<number | null>) => values.some((v) => v !== null);
    if (!has(cutoff) && !has(resonance) && !has(decay)) continue;
    const filterPoints = perStep
      ? resolved.map((entries) => pointsByPlace(entries, voice.target, (lane, value): Omit<FilterPoint, 'at'> | null => {
        const param = open303ParamForLane(lane.parameter);
        if (param === 'cutoff') return { filterCutoff: Math.max(20, value * cutoffScale) };
        return param === 'resonance' ? { filterResonance: value * resonanceScale } : null;
      }, (a, b) => ({ ...a, ...b })))
      : [];
    byTarget[voice.target] = {
      ...(has(cutoff) ? { filterCutoff: cutoff } : {}),
      ...(has(resonance) ? { filterResonance: resonance } : {}),
      ...(has(decay) ? { decay } : {}),
      ...(filterPoints.some(Boolean) ? { filterPoints } : {}),
      perStep,
    };
  }
  return { byTarget, report: finishReport(applied, skips) };
}
