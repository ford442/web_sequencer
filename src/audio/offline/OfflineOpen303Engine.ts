/**
 * Offline Open303-family soft engine (Phase-1 / #974).
 *
 * Faithful TypeScript port of the open303_wrapper.cpp DSP used by the
 * real-time worklet, with an explicit OVERSAMPLE_FACTOR (1|2|4).
 *
 * Designed for worker / freeze / export paths — never touches AudioWorklet.
 * Each instance owns its filter + envelope state (thread-local); concurrent
 * voices must use separate instances.
 */

import { midiToHz } from '@/utils/math';
import type { HighFidCoefficients } from '../../audio-worklets/liveHighFidCoefficients';

export type OversampleFactor = 1 | 2 | 4;

export interface Offline303Params {
  waveform: number;
  cutoff: number;
  resonance: number;
  envMod: number;
  decay: number;
  accent: number;
  volume: number;
  slideTime: number;
  accentDecay: number;
  squareDrv: number;
}

export interface Offline303ModelProfile {
  id: string;
  label: string;
  cutoffBaseHz: number;
  cutoffRangeMul: number;
  resFeedback: number;
  accentFilterBoost: number;
  accentGainBoost: number;
  decayMinS: number;
  decayRangeS: number;
  slideMinS: number;
  slideRangeS: number;
  squareDriveMul: number;
  sawDrive: number;
}

/** Mirrors k303Models open303-family rows in open303_wrapper.cpp. */
export const OFFLINE_303_MODELS: readonly Offline303ModelProfile[] = [
  {
    id: 'stock-open303',
    label: 'Stock Open303',
    cutoffBaseHz: 20,
    cutoffRangeMul: 400,
    resFeedback: 3.9,
    accentFilterBoost: 0.4,
    accentGainBoost: 0.3,
    decayMinS: 0.05,
    decayRangeS: 1.95,
    slideMinS: 0.01,
    slideRangeS: 0.49,
    squareDriveMul: 3.0,
    sawDrive: 0.0,
  },
  {
    id: '1ink303-v1',
    label: '1ink303 v1',
    cutoffBaseHz: 26,
    cutoffRangeMul: 340,
    resFeedback: 4.0,
    accentFilterBoost: 0.35,
    accentGainBoost: 0.38,
    decayMinS: 0.04,
    decayRangeS: 1.6,
    slideMinS: 0.02,
    slideRangeS: 0.6,
    squareDriveMul: 2.4,
    sawDrive: 0.35,
  },
  {
    id: 'experimental-01',
    label: 'Experimental 01',
    cutoffBaseHz: 20,
    cutoffRangeMul: 420,
    resFeedback: 4.15,
    accentFilterBoost: 0.55,
    accentGainBoost: 0.45,
    decayMinS: 0.03,
    decayRangeS: 1.2,
    slideMinS: 0.008,
    slideRangeS: 0.4,
    squareDriveMul: 4.5,
    sawDrive: 0.0,
  },
  {
    id: 'rebirth-338-1.5',
    label: 'ReBirth RB-338 1.5',
    cutoffBaseHz: 22,
    cutoffRangeMul: 380,
    resFeedback: 4.1,
    accentFilterBoost: 0.5,
    accentGainBoost: 0.32,
    decayMinS: 0.04,
    decayRangeS: 1.6,
    slideMinS: 0.02,
    slideRangeS: 0.6,
    squareDriveMul: 3.0,
    sawDrive: 0.2,
  },
  {
    id: 'rebirth-2.0',
    label: 'ReBirth 2.0',
    cutoffBaseHz: 20,
    cutoffRangeMul: 410,
    resFeedback: 3.95,
    accentFilterBoost: 0.6,
    accentGainBoost: 0.42,
    decayMinS: 0.035,
    decayRangeS: 1.4,
    slideMinS: 0.012,
    slideRangeS: 0.5,
    squareDriveMul: 3.4,
    sawDrive: 0.12,
  },
  {
    id: 'mb33-mkii',
    label: 'MB33 mkII',
    cutoffBaseHz: 24,
    cutoffRangeMul: 360,
    resFeedback: 3.85,
    accentFilterBoost: 0.52,
    accentGainBoost: 0.38,
    decayMinS: 0.045,
    decayRangeS: 1.7,
    slideMinS: 0.014,
    slideRangeS: 0.45,
    squareDriveMul: 3.8,
    sawDrive: 0.25,
  },
  {
    id: 'raveolution',
    label: 'Raveolution 309',
    cutoffBaseHz: 18,
    cutoffRangeMul: 440,
    resFeedback: 4.25,
    accentFilterBoost: 0.58,
    accentGainBoost: 0.48,
    decayMinS: 0.028,
    decayRangeS: 1.15,
    slideMinS: 0.006,
    slideRangeS: 0.35,
    squareDriveMul: 4.2,
    sawDrive: 0.08,
  },
] as const;

const ACCENT_VELOCITY_THRESHOLD = 100;
const TWO_PI = Math.PI * 2;

function fastTanh(x: number): number {
  const x2 = x * x;
  return (x * (27 + x2)) / (27 + 9 * x2);
}

export function resolveOffline303Model(modelId: string): Offline303ModelProfile {
  const found = OFFLINE_303_MODELS.find((m) => m.id === modelId);
  // jc303 / unknown → stock open303 coefficients for the soft offline path
  return found ?? OFFLINE_303_MODELS[0];
}

export function clampOversample(factor: number | undefined): OversampleFactor {
  if (factor === 2 || factor === 4) return factor;
  return 1;
}

class MoogFilter {
  private s = [0, 0, 0, 0];

  process(input: number, freqHz: number, k: number, sampleRate: number): number {
    const capped = Math.min(freqHz, sampleRate * 0.49);
    const g = (TWO_PI * capped) / sampleRate;
    const gp = g / (1 + g);
    const fb = k * this.s[3];
    const inFb = fastTanh(input - fb);

    const v0 = (inFb - this.s[0]) * gp;
    const y0 = v0 + this.s[0];
    this.s[0] = y0 + v0;
    const v1 = (y0 - this.s[1]) * gp;
    const y1 = v1 + this.s[1];
    this.s[1] = y1 + v1;
    const v2 = (y1 - this.s[2]) * gp;
    const y2 = v2 + this.s[2];
    this.s[2] = y2 + v2;
    const v3 = (y2 - this.s[3]) * gp;
    const y3 = v3 + this.s[3];
    this.s[3] = y3 + v3;
    return y3;
  }

  reset(): void {
    this.s[0] = this.s[1] = this.s[2] = this.s[3] = 0;
  }
}

export const DEFAULT_OFFLINE_303_PARAMS: Offline303Params = {
  waveform: 0,
  cutoff: 0.35,
  resonance: 0.7,
  envMod: 0.55,
  decay: 0.5,
  accent: 0.7,
  volume: 0.8,
  slideTime: 0.33,
  accentDecay: 0.03,
  squareDrv: 0.25,
};

export class OfflineOpen303Engine {
  private sampleRate: number;
  private oversample: OversampleFactor = 1;
  private profile: Offline303ModelProfile;
  private params: Offline303Params;
  private filter = new MoogFilter();

  private phase = 0;
  private currentFreq = 440;
  private targetFreq = 440;
  private slideCoeff = 1;
  private envLevel = 0;
  private envDecayRate = 0.999;
  private gateOpen = false;
  private accented = false;

  constructor(
    sampleRate = 44100,
    modelId = 'stock-open303',
    params: Partial<Offline303Params> = {},
  ) {
    this.sampleRate = sampleRate;
    this.profile = resolveOffline303Model(modelId);
    this.params = { ...DEFAULT_OFFLINE_303_PARAMS, ...params };
    this.updateDecayRate();
  }

  setOversample(factor: OversampleFactor): void {
    this.oversample = clampOversample(factor);
    this.updateDecayRate();
  }

  getOversample(): OversampleFactor {
    return this.oversample;
  }

  setModel(modelId: string): void {
    this.profile = resolveOffline303Model(modelId);
    this.updateDecayRate();
  }

  setParams(partial: Partial<Offline303Params>): void {
    this.params = { ...this.params, ...partial };
    this.updateDecayRate();
  }

  private effectiveSampleRate(): number {
    return this.sampleRate * this.oversample;
  }

  private updateDecayRate(): void {
    let timeS = this.profile.decayMinS + this.params.decay * this.profile.decayRangeS;
    if (this.accented) timeS *= 0.05 + this.params.accentDecay * 0.95;
    this.envDecayRate = Math.exp(-1 / (this.effectiveSampleRate() * timeS));
  }

  noteOn(midiNote: number, velocity: number): void {
    const freq = midiToHz(midiNote);
    this.targetFreq = freq;

    if (this.gateOpen && this.params.slideTime > 0 && this.currentFreq > 0) {
      const slideSeconds =
        this.profile.slideMinS + this.params.slideTime * this.profile.slideRangeS;
      const ratio = this.targetFreq / this.currentFreq;
      if (ratio > 0 && ratio !== 1) {
        this.slideCoeff = Math.pow(ratio, 1 / (slideSeconds * this.effectiveSampleRate()));
      } else {
        this.slideCoeff = 1;
        this.currentFreq = this.targetFreq;
      }
    } else {
      this.currentFreq = freq;
      this.slideCoeff = 1;
    }

    this.accented = velocity > ACCENT_VELOCITY_THRESHOLD;
    this.gateOpen = true;
    this.envLevel = 1;
    this.updateDecayRate();
  }

  noteOff(_midiNote?: number): void {
    this.gateOpen = false;
  }

  allNotesOff(): void {
    this.gateOpen = false;
    this.envLevel = 0;
    this.currentFreq = this.targetFreq;
    this.slideCoeff = 1;
    this.filter.reset();
  }

  private renderSampleAt(srEff: number): number {
    if (this.slideCoeff !== 1) {
      this.currentFreq *= this.slideCoeff;
      const reached =
        this.slideCoeff > 1
          ? this.currentFreq >= this.targetFreq
          : this.currentFreq <= this.targetFreq;
      if (reached) {
        this.currentFreq = this.targetFreq;
        this.slideCoeff = 1;
      }
    }

    const phaseInc = this.currentFreq / srEff;
    this.phase += phaseInc;
    if (this.phase >= 1) this.phase -= 1;

    let osc: number;
    if (this.params.waveform < 0.5) {
      osc = 2 * this.phase - 1;
      if (this.profile.sawDrive > 0) {
        osc = fastTanh(osc * (1 + this.profile.sawDrive));
      }
    } else {
      const sq = this.phase < 0.5 ? 1 : -1;
      const drive = 1 + this.params.squareDrv * this.profile.squareDriveMul;
      osc = fastTanh(sq * drive);
    }

    this.envLevel *= this.envDecayRate;
    if (this.envLevel < 1e-6) this.envLevel = 0;

    const accentBoost = this.accented
      ? this.params.accent * this.profile.accentFilterBoost * this.envLevel
      : 0;
    const totalCutoff = Math.min(
      1,
      this.params.cutoff + this.params.envMod * this.envLevel + accentBoost,
    );
    const freqHz =
      this.profile.cutoffBaseHz * Math.pow(this.profile.cutoffRangeMul, totalCutoff);
    const k = this.params.resonance * this.profile.resFeedback;
    const filtered = this.filter.process(osc, freqHz, k, srEff);

    // VCA, as open303_wrapper.cpp (#1578): envLevel starts at 0 and decays to
    // a 0 floor, so the voice is silent before the first note-on and after
    // each note dies away. The filter keeps running underneath, as there.
    if (this.envLevel === 0) return 0;
    let gain = this.params.volume * this.envLevel;
    if (this.accented) {
      gain *= 1 + this.params.accent * this.profile.accentGainBoost;
    }
    return filtered * gain;
  }

  process(output: Float32Array, numFrames = output.length): void {
    const n = this.oversample;
    const srEff = this.sampleRate * n;
    if (n === 1) {
      for (let i = 0; i < numFrames; i++) {
        output[i] = this.renderSampleAt(srEff);
      }
      return;
    }
    const invN = 1 / n;
    for (let i = 0; i < numFrames; i++) {
      let acc = 0;
      for (let s = 0; s < n; s++) {
        acc += this.renderSampleAt(srEff);
      }
      output[i] = acc * invN;
    }
  }
}

export interface Offline303Step {
  /** MIDI note number */
  note: number;
  velocity?: number;
  /** Accent if velocity omitted and accent=true */
  accent?: boolean;
  /**
   * Legato / slide into this step (no note-off first). Only openrb-338
   * glides on it; the grid engines retrigger, as their live voices do
   * ({@link playGridPattern}). On a `rebirthRest` step: a sliding rest
   * (divergence 3), whose note-off the module skips and after which the next
   * note arrives legato.
   */
  slide?: boolean;
  /**
   * No note-on on this step (a note still held from an earlier step keeps
   * its gate). openrb-338 closes notes with its own amplitude gate; on the
   * grid engines the previous note decays on through the rest, as live
   * ({@link playGridPattern}).
   */
  rest?: boolean;
  /**
   * With `rest`: a ReBirth rest step (`PartSequence.rests`, RBS imports;
   * docs/audio-engine/openrb338-voice.md, divergence 2). openrb-338 runs its
   * rest note-on with `note` / `velocity` / `accent` (no gate opens) and the
   * rest's own note-off `gate` steps later (default 0.5, half a step), passed
   * on only while no note is held — what live playback sends the voice. A
   * `rest` without it sends nothing. The grid engines play it as a plain
   * `rest`: live, rest records reach the openrb voice only.
   */
  rebirthRest?: boolean;
  /**
   * Gate length in steps (default 1: the note closes where the next step
   * starts). A note slid into has no gate of its own, as live (`playSynth`).
   * On a `rebirthRest` step, the steps to the rest's note-off. Inaudible on
   * the grid engines (a note-off only closes their gate; see
   * {@link playGridPattern}).
   */
  gate?: number;
}

/** A param change at a fractional step. */
export interface Offline303ParamPoint {
  step: number;
  params: Partial<Offline303Params>;
}

export interface Offline303PatternData {
  steps: Offline303Step[];
  /** Seconds per step (default derived from tempo / 4 for 16th notes) */
  stepDurationSec?: number;
  tempo?: number;
  params?: Partial<Offline303Params>;
  /**
   * Per-step param changes (#1384), resolved from the song's automation lanes
   * before the job leaves the main thread (`resolveOffline303ParamSteps`).
   * Entry `i` is merged into the params as step `i` starts and holds until a
   * later entry changes it — what the live scheduler's per-step
   * `scheduleParamAtTime` does to the worklet. Absent / null: no change.
   */
  paramSteps?: ReadonlyArray<Partial<Offline303Params> | null | undefined>;
  /**
   * Param changes inside the steps (the song's modulators), in time order,
   * none on a step's own start: that value is in `paramSteps`.
   */
  paramPoints?: readonly Offline303ParamPoint[];
  /**
   * Diode-ladder coefficients (Phase L3) for the `highfid-cpu` engine. Omitted
   * means the canonical preset. Ignored by every other engine.
   */
  highFidCoefficients?: HighFidCoefficients;
  /**
   * Place step `i` at frame `round(i * stepDur * sampleRate)` instead of
   * `i * round(stepDur * sampleRate)`. The default is the freeze grid; this is
   * for a render that is mixed against other tracks on the exact timeline (the
   * stem export), where the default's per-step rounding drifts — 5.8 ms over 32
   * bars at 120 BPM / 44.1 kHz. Absent: byte-identical to before.
   */
  exactStepTiming?: boolean;
  /**
   * Seconds each step starts at, and the end of the last one (`steps.length + 1`
   * values), in a song whose tempo changes (#1828): step `i` falls at
   * `round(stepTimes[i] * sampleRate)`, a fractional gate end between its two
   * steps, and `stepDurationSec` / `tempo` are not read. A table and not the
   * tempo map: the job goes to a worker, which need not carry the map's code.
   */
  stepTimes?: Float64Array;
}

/**
 * The frame step `step` starts at (`step` may be fractional, for a gate end).
 * Integer steps with `exact` unset are `step * max(1, round(stepDur * sr))`,
 * what every offline 303 loop has always used.
 */
export function stepStartFrame(step: number, stepDur: number, sampleRate: number, exact: boolean | undefined): number {
  if (exact) return Math.round(step * stepDur * sampleRate);
  const framesPerStep = Math.max(1, Math.round(stepDur * sampleRate));
  return Number.isInteger(step) ? step * framesPerStep : Math.round(step * framesPerStep);
}

/** Frame of each (possibly fractional) step of `pattern`, on whichever grid it asks for. */
export function patternStepFrames(pattern: Offline303PatternData, sampleRate: number): (step: number) => number {
  const times = pattern.stepTimes;
  if (times) {
    return (step) => {
      const i = Math.min(Math.floor(step), times.length - 2);
      return Math.round((times[i] + (step - i) * (times[i + 1] - times[i])) * sampleRate);
    };
  }
  const tempo = pattern.tempo ?? 120;
  const stepDur = pattern.stepDurationSec ?? (60 / tempo) / 4; // 16th notes
  return (step) => stepStartFrame(step, stepDur, sampleRate, pattern.exactStepTiming);
}

/** True when a step carries a `rest` or a `gate`, which only an engine with its own gate can play. */
export function patternUsesRestOrGate(pattern: Offline303PatternData): boolean {
  return pattern.steps.some((step) => step.rest === true || step.gate !== undefined);
}

/**
 * What a grid engine's live voice does with a step pattern (#1773).
 *
 * Every live 303 voice but openrb-338 runs behind the native
 * `hyphon::MonoNoteEngine` (emscripten/core/voice.h): a note-on while a note
 * is held releases that note first, so the inner engine never sees a note-on
 * with its gate open — it retriggers, and never glides, whatever the step's
 * slide flag. `playSynth` sends a slid-into note no note-off of its own, but
 * that changes nothing a listener hears: the next note-on releases it anyway.
 * A rest step sends the voice nothing (rest records are the openrb voice's
 * alone, `open303-processor.ts` `pushNote`), so the previous note decays on
 * through it. A note's own note-off (`gate`) only closes the gate, which the
 * Open303 port and the diode ladder read in `noteOn` alone, and the wrapper
 * has always released it by then: inaudible, so not sent.
 *
 * The offline grid renderers play steps this way, so a freeze / stem / WAV
 * export of these voices is what the live part plays: no glide on slide steps
 * (live has none), rests and note lengths rendered rather than refused.
 */
export interface GridVoice {
  noteOn(midiNote: number, velocity: number): void;
  noteOff(midiNote?: number): void;
  setParams(partial: Partial<Offline303Params>): void;
  process(output: Float32Array, numFrames?: number): void;
}

/** Velocity a step plays at: its own, else 120 for an accent flag, else 90. */
export function gridStepVelocity(step: Offline303Step): number {
  return step.velocity ?? (step.accent ? 120 : 90);
}

/**
 * Render `pattern` through `engine` with the live note discipline above.
 * Step `i` occupies `[startOf(i), startOf(i + 1))`.
 */
export function playGridPattern(
  engine: GridVoice,
  pattern: Offline303PatternData,
  sampleRate: number,
  blockSize: number,
): Float32Array {
  const startOf = patternStepFrames(pattern, sampleRate);
  const totalFrames = startOf(pattern.steps.length);
  const out = new Float32Array(totalFrames);
  const block = new Float32Array(blockSize);

  let write = 0;
  const playTo = (frame: number) => {
    while (write < frame) {
      const n = Math.min(blockSize, frame - write);
      engine.process(block, n);
      out.set(block.subarray(0, n), write);
      write += n;
    }
  };
  const points = pattern.paramPoints ?? [];
  let nextPoint = 0;
  let held = -1;
  for (let i = 0; i < pattern.steps.length; i++) {
    const step = pattern.steps[i];
    // Per-step automation (#1384): see Offline303PatternData.paramSteps.
    const changes = pattern.paramSteps?.[i];
    if (changes) engine.setParams(changes);
    if (!step.rest) {
      // MonoNoteEngine: release the held note, then the note-on — a retrigger.
      if (held >= 0) engine.noteOff(held);
      engine.noteOn(step.note, gridStepVelocity(step));
      held = step.note;
    }

    for (; nextPoint < points.length && points[nextPoint].step < i + 1; nextPoint++) {
      playTo(startOf(points[nextPoint].step));
      engine.setParams(points[nextPoint].params);
    }
    playTo(startOf(i + 1));
  }
  return out;
}

/**
 * Render a step pattern through a fresh OfflineOpen303Engine instance, as the
 * live voice plays it ({@link playGridPattern}).
 * Deterministic for a given (modelId, pattern, oversample, sampleRate).
 */
export function renderOffline303Pattern(
  modelId: string,
  pattern: Offline303PatternData,
  options: {
    oversample?: OversampleFactor;
    sampleRate?: number;
    blockSize?: number;
  } = {},
): Float32Array {
  const sampleRate = options.sampleRate ?? 44100;
  const engine = new OfflineOpen303Engine(sampleRate, modelId, pattern.params);
  engine.setOversample(clampOversample(options.oversample));
  return playGridPattern(engine, pattern, sampleRate, options.blockSize ?? 128);
}

/** True when `pattern` carries at least one per-step param change. */
export function patternHasParamSteps(pattern: Offline303PatternData): boolean {
  return !!pattern.paramSteps?.some((changes) => !!changes && Object.keys(changes).length > 0);
}

/** Mix mono voice buffers sample-wise (OpenMP analogue on the JS side). */
export function mixVoiceBuffersJs(
  voices: Float32Array[],
  gains?: number[],
): Float32Array {
  if (voices.length === 0) return new Float32Array(0);
  const len = voices[0].length;
  const out = new Float32Array(len);
  for (let v = 0; v < voices.length; v++) {
    const voice = voices[v];
    const g = gains?.[v] ?? 1;
    const n = Math.min(len, voice.length);
    for (let i = 0; i < n; i++) {
      out[i] += voice[i] * g;
    }
  }
  return out;
}

/** True if buffer contains NaN or Infinity. */
export function bufferHasNonFinite(buf: Float32Array): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (!Number.isFinite(buf[i])) return true;
  }
  return false;
}
