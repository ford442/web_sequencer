/**
 * AutomationScheduler
 *
 * Bridges the automation store and the Open303Manager (and future engines) by
 * scheduling parameter changes ahead of time using AudioContext timing.
 *
 * Two input sources are supported:
 *   1. `UnifiedAutomationLane` — step-indexed lanes from the automation store
 *      (recorded, imported AI, or converted from .rbs).
 *   2. `ResolvedTrakEvent[]` — sub-step tick events parsed from the RBS TRAK
 *      chunk (~24 PPQ). These provide authentic, zipper-free parameter curves
 *      that match ReBirth playback behaviour.
 *
 * For each scheduled value the scheduler:
 *   - Uses `AudioParam.setValueAtTime` + `linearRampToValueAtTime` when a
 *     native AudioParam is available (e.g. StereoPanner.pan, GainNode.gain).
 *   - Otherwise sends a frame-stamped record on the engine's control-plane
 *     route (#1497): the 303, Prophecy, macro and PCF worklets apply it on the
 *     frame of its audio time. No main-thread timer is involved.
 *
 * Song-mode arrangement: when `advanceSongStructure` is provided the scheduler
 * calls it at bar boundaries so the active pattern slots advance in sync with
 * the audio clock.
 *
 * @see Issue #669 — Automation foundation (UnifiedAutomationLane, store)
 * @see Issue #671 — RBS full parser (TRAK events)
 * @see Issue #(this) — Automation Playback Scheduler + Open303 wiring
 */

import type {
  UnifiedAutomationLane,
  AutomationTarget,
  ResolvedTrakEvent,
  AutomationSchedulerConfig,
} from '../../types';
import type { Open303Manager } from '../../engines/Open303Manager';
import type { ProphecyManager } from '../../engines/ProphecyManager';
import type { MacroManager } from '../../engines/MacroManager';
import { isMacroAutomationParam } from '../../engines/MacroParams';
import type { PcfEffect } from '../../engines/PcfEffect';
import { pcfLaneFanout } from '../pcf/pcfInsert';
import type { WamHost } from '../wam/WamHost';
import type { MixerHost } from '../mixer/MixerHost';
import { mixLaneTarget, mixLaneValue } from '../mixer/mixParams';
import {
  playbackHealthMonitor,
  PLAYBACK_THRESHOLDS,
} from '../playback/PlaybackHealthMonitor';
import {
  isTrakParamAutomationEvent,
  isTrakPatternSelectEvent,
  normaliseTrakParamValue,
  resolveTrakParamMapping,
} from '../../importers/rbs/trakControllers';
import {
  PROPHECY_LANE_PARAMS,
  open303ParamForLane,
  pcfLaneOverride,
  resolveLaneValuesAtStep,
  type ModPoint,
  type Open303LaneParam,
  type ResolvedLaneValue,
} from './laneResolver';
import { LockLayer, type LockPart } from './lockLanes';
import { liveModulationStore, modulationStore } from '../../stores/modulationStore';
import { FollowerPlayer } from '../modulation/FollowerPlayer';
import { ModulationLayer, type ModBase, type ModStep } from '../modulation/ModulationLayer';
import { TrakBases } from '../modulation/TrakBases';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Resolve delta-tick events into absolute-tick events. */
export function resolveTrakDeltas(
  events: Array<{ deltaTick: number; trackIndex: number; ctrlId: number; value: number; eventKind?: ResolvedTrakEvent['eventKind'] }>
): ResolvedTrakEvent[] {
  let tick = 0;
  const result: ResolvedTrakEvent[] = new Array<ResolvedTrakEvent>(events.length);
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    tick += ev.deltaTick;
    result[i] = {
      tick,
      trackIndex: ev.trackIndex,
      ctrlId: ev.ctrlId,
      value: ev.value,
      eventKind: ev.eventKind,
    };
  }
  return result;
}

/**
 * Convert a raw TRAK value for a per-track controller into a normalised float.
 * Uses track-local param mapping — not the legacy automation lane enum.
 */
export function normaliseTrakValue(
  trackIndex: number,
  ctrlId: number,
  rawValue: number,
): number {
  return normaliseTrakParamValue(trackIndex, ctrlId, rawValue);
}

// ---------------------------------------------------------------------------
// AutomationScheduler
// ---------------------------------------------------------------------------

/** Default ramp duration for smooth param changes (seconds). */
const DEFAULT_RAMP_S = 0.05;
/** Default pulses per quarter note (ReBirth native). */
const DEFAULT_PPQ = 24;

/** Clamp a value to the [0, 1] range. */
function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/** Open303Manager setter for each 303 lane param (lane names: `laneResolver`). */
const OPEN303_SETTERS: Record<Exclude<Open303LaneParam, 'slide'>, string> = {
  cutoff: 'setCutoff',
  resonance: 'setResonance',
  decay: 'setDecay',
  envMod: 'setEnvMod',
  accent: 'setAccent',
  volume: 'setVolume',
  drive: 'setDrive',
  tuning: 'setTuning',
  abMix: 'setAbMix',
};

/**
 * Called once per bar/song-measure when song mode is active so the app can
 * advance to the next pattern slot.
 */
export type SongAdvanceFn = (nextMeasureIndex: number) => void;

type SchedulerMixer = Pick<MixerHost, 'automate' | 'release' | 'releaseParam' | 'tap'>;

export class AutomationScheduler {
  private readonly ctx: AudioContext;
  /**
   * Reference to the Open303Manager used for 303 parameter scheduling.
   * May be `null` at construction time (the manager is created
   * asynchronously after the scheduler) and updated via
   * {@link setOpen303Manager}.  All switch-case branches that touch this
   * field guard against `null` before use.
   */
  private open303Manager: Open303Manager | null;
  private prophecyManager: ProphecyManager | null = null;
  private macroManager: MacroManager | null = null;
  private pcfEffect: PcfEffect | null = null;
  private wamHost: WamHost | null = null;
  private mixerHost: SchedulerMixer | null = null;

  private readonly rampDuration: number;
  private readonly ppq: number;

  /** Coalesce duplicate lane/TRAK events in the same 1 ms audio-time bucket. */
  private recentScheduleBuckets = new Map<string, number>();

  /** The parameter locks being held, and when their step was scheduled. */
  private readonly locks = new LockLayer();
  private lastStepTime = 0;

  /** The song's modulators (docs/automation.md), over the lanes and locks of each step. */
  private readonly modulation: ModulationLayer = new ModulationLayer({ level: (id) => this.followers.level(id), deferFollowed: true });
  private readonly followers = new FollowerPlayer(() => this.modulation, {
    now: () => this.ctx.currentTime,
    play: (target, parameter, points, time, length) => this._schedulePoints(target, parameter, points, time, length),
  });
  private readonly trakBases = new TrakBases();
  private knobs: ModBase = () => null;
  private readonly liveModulation = { read: (target: AutomationTarget, parameter: string) => this.modulatedValue(target, parameter) };
  /** Seconds the step begun last sounds for. */
  private lastStepLength = 0;

  constructor(
    audioContext: AudioContext,
    open303Manager: Open303Manager | null = null,
    config: AutomationSchedulerConfig = {}
  ) {
    this.ctx = audioContext;
    this.open303Manager = open303Manager;
    this.rampDuration = config.rampDuration ?? DEFAULT_RAMP_S;
    this.ppq = config.ppq ?? DEFAULT_PPQ;
  }

  // --------------------------------------------------------------------------
  // Public API
  // --------------------------------------------------------------------------

  /**
   * Update the Open303Manager reference (useful if the manager is created
   * after the scheduler).
   */
  setOpen303Manager(manager: Open303Manager | null): void {
    this.open303Manager = manager;
  }

  /**
   * Update the PcfEffect reference (useful if the effect is created/destroyed
   * dynamically).  Set to null to disable PCF automation scheduling.
   */
  setPcfEffect(effect: PcfEffect | null): void {
    this.pcfEffect = effect;
  }

  /** Route `target: 'wam'` lanes to a mounted WAM2 slot (`parameter` = `slotId/paramId`). */
  setWamHost(host: WamHost | null): void {
    this.wamHost = host;
  }

  /** Route the `mix*` lanes to the channel strips. */
  setMixerHost(host: SchedulerMixer | null): void {
    this.mixerHost = host;
  }

  /** Update ProphecyManager for audio-clock vowel/portamento automation. */
  setProphecyManager(manager: ProphecyManager | null): void {
    this.prophecyManager = manager;
  }

  /** Update MacroManager for the `macro*` knob lanes on synthA / synthB (sample-accurate). */
  setMacroManager(manager: MacroManager | null): void {
    this.macroManager = manager;
  }

  /**
   * Schedule automation from `UnifiedAutomationLane` data for a window of
   * steps starting at `fromStep`.
   *
   * Call this once per scheduler tick (16th-note step) from `useStepHandler`.
   *
   * @param lanes        Active automation lanes for the current pattern.
   * @param fromStep     First step to schedule (inclusive).
   * @param stepCount    Number of steps to look ahead (default: 1).
   * @param stepTime     Duration of one step in seconds.
   * @param baseAudioTime AudioContext time corresponding to `fromStep`.
   * @param fromSongStep Song position of `fromStep` while Song Mode plays;
   *                     `timeline: 'song'` lanes are read there.
   */
  scheduleFromLanes(
    lanes: readonly UnifiedAutomationLane[],
    fromStep: number,
    stepCount: number,
    stepTime: number,
    baseAudioTime: number,
    fromSongStep?: number
  ): void {
    if (!lanes.length) return;

    for (let i = 0; i < stepCount; i++) {
      const step = fromStep + i;
      const stepAudioTime = baseAudioTime + i * stepTime;

      // The same resolver the offline renders read (#1384), so a bounce plays
      // the values scheduled here.
      const songStep = fromSongStep === undefined ? undefined : fromSongStep + i;
      for (const { lane, value } of resolveLaneValuesAtStep(lanes, step, songStep)) {
        this._scheduleParam(
          lane.target,
          lane.parameter,
          value,
          stepAudioTime,
          this.rampDuration
        );
      }
    }
  }

  /**
   * A step is about to be played: move the song's modulators to it. Call it on
   * every step, ahead of the notes and {@link scheduleStep}. `knobs` says where
   * a parameter stands with no lane and no lock. Returns the layer when it
   * moves something, for what a note plays with.
   */
  beginStep(step: ModStep & { time: number }, knobs: ModBase): ModulationLayer | null {
    const modulation = modulationStore.getSnapshot();
    this.knobs = knobs;
    this.lastStepLength = step.length;
    this.modulation.advance(modulation, step);
    this.followers.follow(modulation, this.mixerHost);
    liveModulationStore.set(this.modulation.active ? this.liveModulation : null);
    return this.modulation.active ? this.modulation : null;
  }

  /** Where a parameter with no lane and no lock stands at `time`. */
  modulationBase(target: AutomationTarget, parameter: string, time: number): number | null {
    return this.trakBases.at(target, parameter, time) ?? this.knobs(target, parameter);
  }

  /** Where a modulator has `target.parameter` right now (0–1), or null when none is moving it. */
  modulatedValue(target: AutomationTarget, parameter: string): number | null {
    return this.modulation.valueAtTime(target, parameter, this.ctx.currentTime);
  }

  /**
   * Schedule one step of live playback: `lanes` (those in scope) with the
   * playing parts' parameter locks layered on top, and the modulators over
   * both. The patch comes back on the step after a lock, so call it on every
   * step, with or without lanes.
   */
  scheduleStep(
    lanes: UnifiedAutomationLane[],
    parts: readonly LockPart[],
    step: number,
    stepTime: number,
    audioTime: number,
    songStep?: number
  ): void {
    this.lastStepTime = audioTime;
    const layered = this.locks.layer(lanes, parts, step, songStep);
    const values = resolveLaneValuesAtStep(layered, step, songStep);
    const played = this.modulation.apply(values, (target, parameter) => this.modulationBase(target, parameter, audioTime));
    if (played === values) this.scheduleFromLanes(layered, step, 1, stepTime, audioTime, songStep);
    else for (const value of played) this._scheduleResolved(value, audioTime);
  }

  /**
   * Schedule automation from pre-resolved TRAK events.
   *
   * @param events         Absolute-tick events (use `resolveTrakDeltas` first).
   * @param tempo          Current BPM (needed for tick → seconds conversion).
   * @param baseAudioTime  AudioContext time for tick 0.
   * @param fromTick       Only schedule events at or after this tick.
   * @param toTick         Only schedule events strictly before this tick.
   */
  scheduleFromTrakEvents(
    events: ResolvedTrakEvent[],
    tempo: number,
    baseAudioTime: number,
    fromTick: number,
    toTick: number
  ): void {
    if (!events.length) return;
    const tickSeconds = 60 / (tempo * this.ppq);
    this.modulation.use(modulationStore.getSnapshot());

    for (const ev of events) {
      if (ev.tick < fromTick || ev.tick >= toTick) continue;

      // Arrangement events (pattern select) must not hit knob setters.
      if (isTrakPatternSelectEvent(ev.trackIndex, ev.ctrlId, ev.eventKind)) continue;
      if (!isTrakParamAutomationEvent(ev.trackIndex, ev.ctrlId, ev.eventKind)) continue;

      const mapping = resolveTrakParamMapping(ev.trackIndex, ev.ctrlId);
      if (!mapping) continue;

      const audioTime = baseAudioTime + (ev.tick - fromTick) * tickSeconds;
      const normValue = normaliseTrakValue(ev.trackIndex, ev.ctrlId, ev.value);

      this.trakBases.add(mapping.target, mapping.parameter, normValue, audioTime);
      if (this.modulation.moves(mapping.target, mapping.parameter)) continue;
      this._scheduleParam(
        mapping.target,
        mapping.parameter,
        normValue,
        audioTime,
        this.rampDuration
      );
    }
  }

  /**
   * Cancel all pending scheduled automation events.
   * Call this when playback stops.
   */
  cancelAll(): void {
    // The PCF holds what the lookahead sent until its frame: drop it.
    if (this.pcfEffect) pcfLaneFanout(this.pcfEffect).cancelScheduledAutomation();
    // The strips go back to the song's own settings.
    this.mixerHost?.release();
    this.recentScheduleBuckets.clear();
    // Locked params go back to the patch, after the last step already sent ahead.
    const at = Math.max(this.lastStepTime, this.ctx.currentTime);
    for (const { lane, value } of this.locks.release()) {
      this._scheduleParam(lane.target, lane.parameter, value, at, this.rampDuration);
    }
    // So do modulated ones, after the points of that step.
    const past = Math.max(this.lastStepTime + this.lastStepLength, this.ctx.currentTime);
    this.followers.stop();
    liveModulationStore.set(null);
    for (const value of this.modulation.release((target, parameter) => this.knobs(target, parameter))) this._scheduleResolved(value, past);
    this.trakBases.clear();
    this.recentScheduleBuckets.clear();
  }

  /** One parameter of a step: its lane or lock value, the points of a modulator, or its return to the base. */
  private _scheduleResolved({ lane: { target, parameter }, value, points, released }: ResolvedLaneValue, time: number): void {
    if (points) return this._schedulePoints(target, parameter, points, time, this.lastStepLength);
    if (released) {
      const mix = mixLaneTarget(target, parameter);
      if (mix) return this.mixerHost?.releaseParam(mix.track, mix.param, time);
      // The PCF plays its own knobs and pattern again once nothing overrides them.
      if (target === 'master') return this._clearPcfParam(parameter, time);
    }
    this._scheduleParam(target, parameter, value, time, this.rampDuration);
  }

  /** The points of a modulated parameter, `length` seconds from `time`, less those a late step has missed. */
  private _schedulePoints(target: AutomationTarget, parameter: string, points: readonly ModPoint[], time: number, length: number): void {
    const now = this.ctx.currentTime;
    const timed = points.map(({ at, value }) => ({ time: time + at * length, value }))
      .filter((_, i, all) => i === all.length - 1 || all[i + 1].time > now);
    if ((target === 'synthA' || target === 'synthB') && isMacroAutomationParam(parameter)) {
      this.macroManager?.scheduleParamPoints(target === 'synthA' ? 'partA' : 'partB', parameter, timed);
      return;
    }
    for (const point of timed) this._dispatchParam(target, parameter, point.value, point.time, this.rampDuration);
  }

  // --------------------------------------------------------------------------
  // Parameter dispatch
  // --------------------------------------------------------------------------

  /**
   * Route a normalised parameter value to the correct engine at `audioTime`.
   *
   * For AudioParam-backed nodes (pan, gain) the value is scheduled directly via
   * the Web Audio API scheduling methods so the change is sample-accurate.
   *
   * For worklet-based nodes the change is a record stamped with the frame of
   * `audioTime`, which the worklet applies on that frame.
   */
  private _effectiveAudioTime(audioTime: number, target?: string, parameter?: string): number {
    const nowAudio = this.ctx.currentTime;
    const lagMs = Math.max(0, (nowAudio - audioTime) * 1000);
    if (lagMs > 0) {
      playbackHealthMonitor.recordSchedulerLag(lagMs, target, parameter);
    }
    if (lagMs >= PLAYBACK_THRESHOLDS.schedulerLagDropMs) {
      return nowAudio;
    }
    return audioTime;
  }

  private _shouldSkipDuplicate(target: AutomationTarget, parameter: string, audioTime: number): boolean {
    const bucket = Math.floor(audioTime * 1000);
    const key = `${target}:${parameter}`;
    const prev = this.recentScheduleBuckets.get(key);
    if (prev === bucket) return true;
    this.recentScheduleBuckets.set(key, bucket);
    return false;
  }

  private _scheduleParam(
    target: AutomationTarget,
    parameter: string,
    value: number,
    audioTime: number,
    rampDuration: number
  ): void {
    if (this._shouldSkipDuplicate(target, parameter, audioTime)) return;
    this._dispatchParam(target, parameter, value, audioTime, rampDuration);
  }

  private _dispatchParam(
    target: AutomationTarget,
    parameter: string,
    value: number,
    audioTime: number,
    rampDuration: number
  ): void {
    const mix = mixLaneTarget(target, parameter);
    if (mix) {
      this.mixerHost?.automate(
        mix.track,
        mix.param,
        mixLaneValue(parameter, value),
        this._effectiveAudioTime(audioTime, target, parameter),
      );
      return;
    }

    const mgr = this.open303Manager;

    if (
      (target === 'synthA' || target === 'synthB') &&
      PROPHECY_LANE_PARAMS.has(parameter) &&
      this.prophecyManager
    ) {
      const part = target === 'synthA' ? 'partA' : 'partB';
      const effectiveTime = this._effectiveAudioTime(audioTime, target, parameter);
      this.prophecyManager.scheduleParamAtTime(
        part,
        parameter as 'vowel' | 'portamento' | 'formantShift',
        value,
        effectiveTime,
      );
      return;
    }

    if ((target === 'synthA' || target === 'synthB') && isMacroAutomationParam(parameter)) {
      // Lands on its own frame in the macro worklet; a part that is not on a
      // macro model simply ignores it (the native param is per part).
      this.macroManager?.scheduleParamAtTime(
        target === 'synthA' ? 'partA' : 'partB',
        parameter,
        value,
        this._effectiveAudioTime(audioTime, target, parameter),
      );
      return;
    }

    switch (target) {
      case 'synthA': {
        if (!mgr || !mgr.isLead303Ready()) return;
        this._apply303Param(mgr, 'lead303', parameter, value, audioTime, rampDuration);
        break;
      }
      case 'synthB': {
        if (!mgr || !mgr.isBass1Ready()) return;
        this._apply303Param(mgr, 'bass1', parameter, value, audioTime, rampDuration);
        break;
      }
      case 'bass2': {
        if (!mgr || !mgr.isBass2Ready()) return;
        this._apply303Param(mgr, 'bass2', parameter, value, audioTime, rampDuration);
        break;
      }
      case 'master': {
        if (!this.pcfEffect) return;
        const effectiveTime = this._effectiveAudioTime(audioTime, target, parameter);
        this._applyPcfParam(this.pcfEffect, parameter, value, effectiveTime);
        break;
      }
      case 'wam': {
        if (!this.wamHost) return;
        const slash = parameter.indexOf('/');
        if (slash <= 0) return;
        const slotId = parameter.slice(0, slash);
        const paramId = parameter.slice(slash + 1);
        const effectiveTime = this._effectiveAudioTime(audioTime, target, parameter);
        this.wamHost.setParam(slotId, paramId, clamp01(value), effectiveTime);
        break;
      }
      default:
        break;
    }
  }

  /**
   * Apply a single parameter change to an Open303 instance.
   *
   * For parameters whose normalised range maps directly to the Open303 setter
   * (0–1) the value is forwarded unchanged.  Cutoff uses a separate scaling
   * path (the manager already handles Hz→0–1 conversion so we pass the raw
   * 0–1 normalised value).
   */
  private _apply303Param(
    mgr: Open303Manager,
    voice: 'bass1' | 'bass2' | 'lead303',
    parameter: string,
    value: number,
    audioTime: number,
    _rampDuration: number
  ): void {
    const v = clamp01(value);
    const param = open303ParamForLane(parameter);
    if (!param) return;
    const effectiveTime = this._effectiveAudioTime(audioTime, voice, parameter);
    if (param === 'slide') {
      mgr.scheduleSlideAtTime(voice, v > 0.5, effectiveTime);
      return;
    }
    mgr.scheduleParamAtTime(voice, OPEN303_SETTERS[param], v, effectiveTime);
  }

  /**
   * Apply a single PCF parameter change using the PcfEffect automation API.
   *
   * @param pcf       The active PcfEffect instance.
   * @param parameter RBS/automation parameter name (pcfCutoff | pcfResonance | pcfEnvAmount).
   * @param value     Normalised 0–1 value (from automation lane or TRAK event).
   * @param audioTime Context time the change lands on, as a frame in the worklet.
   */
  private _applyPcfParam(pcf: PcfEffect, parameter: string, value: number, audioTime: number): void {
    // Same conversion the offline renders use (`pcfLaneOverride`).
    const override = pcfLaneOverride(parameter, value);
    if (!override) return;
    // The master PCF, plus any placed PCF that follows the master lanes.
    const target = pcfLaneFanout(pcf);
    if (override.cutoffHz !== undefined) target.setAutomationCutoff(override.cutoffHz, audioTime);
    if (override.resonanceMidi !== undefined) target.setAutomationResonance(override.resonanceMidi, audioTime);
    if (override.envAmountNorm !== undefined) target.setAutomationEnvAmount(override.envAmountNorm, audioTime);
  }

  private _clearPcfParam(parameter: string, audioTime: number): void {
    if (!this.pcfEffect) return;
    const target = pcfLaneFanout(this.pcfEffect);
    if (parameter === 'pcfCutoff') target.setAutomationCutoff(undefined, audioTime);
    if (parameter === 'pcfResonance') target.setAutomationResonance(null, audioTime);
    if (parameter === 'pcfEnvAmount') target.setAutomationEnvAmount(null, audioTime);
  }
}

// trakCtrlToTargetParam removed — per-track mapping lives in trakControllers.ts
