/**
 * Parameter locks as the lanes the scheduler plays (docs/automation.md,
 * "Parameter locks"). A lock is a pattern-local lane value, so it goes where
 * lanes go: `AutomationScheduler` live, `resolveLaneTimeline` offline, both
 * through the {@link LockLayer} below.
 *
 * On each step the layer puts one synthetic lane per lock ahead of the clip
 * and song lanes, and drops the lanes that drive the same engine parameter
 * there: the lock wins for the length of its step. On the step after, the
 * parameter goes back to whatever plays it (a lane), or to the patch, which
 * the layer sends once, last in line.
 */

import type { Bass2Params, PartSequence, SynthParams, UnifiedAutomationLane } from '../../types';
import { isLockable } from '../../sequencer/paramLocks/knobScale';
import { hasLocks, locksAt, type LockValues } from '../../sequencer/paramLocks/locks';
import { isMacroAutomationParam, macroControlKnob, resolveMacroParams } from '../../engines/MacroParams';
import { DEFAULT_303_PARAMS } from '../../engines/Open303Params';
import {
  OPEN303_CUTOFF_FULL_SCALE_HZ,
  OPEN303_RESONANCE_FULL_SCALE,
  open303ParamForLane,
  resolveLaneValuesAtStep,
  type LaneTimeline,
  type Open303LaneTarget,
  type ResolvedLaneValue,
} from './laneResolver';

/** A part whose engine takes scheduled params: its patch, and the step's locks. */
export interface LockPart {
  target: Open303LaneTarget;
  patch: SynthParams | Bass2Params;
  locks: LockValues | null;
}

/** What `parameter` drives on a synth target: spellings of one engine param share a key. Null: nothing scheduled. */
function engineParam(parameter: string): string | null {
  return open303ParamForLane(parameter) ?? (isMacroAutomationParam(parameter) ? parameter : null);
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

/**
 * The lane value a knob at `knob` sends. The DECAY knob covers 0–2 s of a patch
 * the 303 clamps at 1, so the voice's 0–1 is reached at half the knob's travel.
 */
export function lockLaneValue(parameter: string, knob: number): number {
  return clamp01(open303ParamForLane(parameter) === 'decay' ? knob * 2 : knob);
}

/** Where the knob stands for a lane value: {@link lockLaneValue} the other way. */
export function laneKnobValue(parameter: string, value: number): number {
  return open303ParamForLane(parameter) === 'decay' ? value / 2 : value;
}

/**
 * The lane value the patch itself stands at: where a parameter goes back to
 * after a lock, and what a modulator moves it from.
 */
export function patchLaneValue(target: Open303LaneTarget, key: string, patch: SynthParams | Bass2Params): number | null {
  const bass2 = target === 'bass2' ? patch as Bass2Params : null;
  const synth = patch as SynthParams;
  switch (key) {
    case 'cutoff': return clamp01((bass2 ? bass2.cutoff : synth.filterCutoff) / OPEN303_CUTOFF_FULL_SCALE_HZ);
    case 'resonance': return clamp01((bass2 ? bass2.resonance : synth.filterResonance) / OPEN303_RESONANCE_FULL_SCALE);
    case 'decay': return clamp01(patch.decay);
    case 'volume': return clamp01(patch.volume);
    case 'drive': return clamp01(patch.drive ?? 0);
    // SYNTH A / B have no knob for these: their 303 stands at its defaults.
    case 'envMod': return clamp01(bass2 ? bass2.envMod : DEFAULT_303_PARAMS.envMod);
    case 'accent': return clamp01(bass2 ? bass2.accent : DEFAULT_303_PARAMS.accent);
    // No knob sets these two on the voice: concert pitch, and the A/B switch's side.
    case 'tuning': return 0.5;
    case 'abMix': return clamp01(patch.model303Extra?.ab?.mix ?? 0);
    // Prophecy parts (`ProphecyManager.applyParams`); a vowel lane covers its five vowels.
    case 'vowel': return clamp01((synth.vowel ?? 0) / 4);
    case 'portamento': return clamp01(synth.portamento ?? 0);
    case 'formantShift': return clamp01(synth.formantShift ?? 0);
    default:
      return isMacroAutomationParam(key) ? macroControlKnob(key, resolveMacroParams(synth.macro)) : null;
  }
}

function lockLane(target: Open303LaneTarget, parameter: string, value: number): UnifiedAutomationLane {
  return {
    id: `lock:${target}:${parameter}`,
    name: `${target} ${parameter} lock`,
    target,
    parameter,
    source: 'manual',
    scope: 'song',
    interpolation: 'step',
    enabled: true,
    points: [{ step: 0, value }],
  };
}

/** A lane the {@link LockLayer} made (reports count locks on their own). */
export function isLockLane(lane: Pick<UnifiedAutomationLane, 'id'>): boolean {
  return lane.id.startsWith('lock:');
}

/** The params one step had locked, by `target:engine param`, with the part they belong to. */
type HeldLocks = Map<string, { part: LockPart; key: string; parameter: string }>;

/** Follows the locks from step to step. One per playback (live) or per timeline (offline). */
export class LockLayer {
  /** What the last step had locked. */
  private held: HeldLocks = new Map();

  /**
   * What plays on this step: `lanes` (those in scope) with `parts`' locks on
   * top. Returns `lanes` itself when no lock starts or ends here.
   */
  layer(
    lanes: readonly UnifiedAutomationLane[],
    parts: readonly LockPart[],
    step: number,
    songStep?: number,
  ): readonly UnifiedAutomationLane[] {
    let now: HeldLocks | null = null;
    const locked: UnifiedAutomationLane[] = [];
    for (const part of parts) {
      if (!part.locks) continue;
      for (const parameter in part.locks) {
        const key = engineParam(parameter);
        if (key === null || !isLockable(part.target, parameter)) continue;
        locked.push(lockLane(part.target, parameter, lockLaneValue(parameter, part.locks[parameter])));
        (now ??= new Map() as HeldLocks).set(`${part.target}:${key}`, { part, key, parameter });
      }
    }
    if (!now && this.held.size === 0) return lanes;

    const out = now
      ? [...locked, ...lanes.filter((lane) => {
        const key = engineParam(lane.parameter);
        return key === null || !now.has(`${lane.target}:${key}`);
      })]
      : [...lanes];
    for (const [id, was] of this.held) {
      if (now?.has(id)) continue;
      const covered = lanes.filter((lane) => lane.target === was.part.target && engineParam(lane.parameter) === was.key);
      if (resolveLaneValuesAtStep(covered, step, songStep).length > 0) continue;
      const patch = parts.find((part) => part.target === was.part.target)?.patch ?? was.part.patch;
      const value = patchLaneValue(was.part.target, was.key, patch);
      if (value !== null) out.push(lockLane(was.part.target, was.parameter, value));
    }
    this.held = now ?? (new Map() as HeldLocks);
    return out;
  }

  /** The patch values that undo the locks still held (transport stop), and forget them. */
  release(): ResolvedLaneValue[] {
    const lanes = this.layer([], [], 0);
    return lanes.map((lane) => ({ lane, value: lane.points[0].value }));
  }
}

/** A synth part of an offline render: its patch, and its steps on the render's flat axis. */
export interface OfflineLockPart {
  target: Open303LaneTarget;
  patch: SynthParams | Bass2Params;
  sequence: PartSequence;
}

/** `timeline` with the locks of `parts` layered over its lanes, as live playback layers them. */
export function withLocks(timeline: LaneTimeline, parts: readonly OfflineLockPart[]): LaneTimeline {
  const locked = parts.filter((part) => hasLocks(part.sequence));
  if (locked.length === 0) return timeline;
  return {
    ...timeline,
    lockLayer: () => {
      const layer = new LockLayer();
      return (lanes, globalStep, step, songStep) => layer.layer(
        lanes,
        locked.map(({ target, patch, sequence }) => ({ target, patch, locks: locksAt(sequence, globalStep) })),
        step,
        songStep,
      );
    },
  };
}
