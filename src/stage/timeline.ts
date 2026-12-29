/**
 * STAGE's one source of truth: song → timed visual events, as a pure function.
 *
 * Live playback and the video export both draw from the `StageTimeline` this
 * builds, so they cannot differ. It is laid out on the straight grid the
 * offline renders use (`songTimeline.ts`): event times are seconds from the
 * start of the bounced audio. The live clock maps the swung transport onto it
 * (`liveClock.ts`). Nothing here reads a store, a clock or `Math.random`.
 */
import type { Arrangement, PatternClip, TrackKey } from '@/types';
import type { StemExportInput } from '@/utils/stemExportTypes';
import { NUM_STEPS, TRACK_KEYS } from '@/constants';
import { clipAt } from '@/arrangement/playback';
import { lastClipEnd } from '@/arrangement/model';
import { createTempoMap, STEPS_PER_BEAT, type TempoMap } from '@/arrangement/tempoMap';
import { tempoMapTiming, uniformStepTiming, type StepTiming } from '@/arrangement/stepTiming';
import { resolveArrangementTimeline, stepDurationSeconds, type ResolvedTimeline } from '@/utils/songTimeline';
import { withLocks } from '@/audio/automation/lockLanes';
import { open303ParamForLane, resolveLaneTimeline } from '@/audio/automation/laneResolver';
import { measurePassStarts, mixSeed, renderNoteFxTimeline } from '@/sequencer/noteFx/chain';
import { chainIsActive, type NoteFxTrack } from '@/sequencer/noteFx/types';
import { NEUTRAL_MIXER } from '@/audio/mixer/model';
import { withModulation } from '@/audio/modulation/offline';
import { DEFAULT_TIME_SIGNATURE, noteToMidi } from '@/utils/musicTheory';
import { trackLoopLength, transportGrid } from '@/utils/songMeter';
import { pickFlashes, type StageFlash } from './flashLimit';
import { buildWords, type StagePhrase, type StageWord } from './words';

export const STAGE_VOICES = ['partA', 'partB', 'bass2'] as const;
export type StageVoice = (typeof STAGE_VOICES)[number];
export const STAGE_DRUMS = ['kick', 'snare', 'closedHat', 'openHat'] as const;
export type StageDrum = (typeof STAGE_DRUMS)[number];
/** The four knobs of a voice whose lanes STAGE follows. */
export const STAGE_KNOBS = ['cutoff', 'resonance', 'decay', 'drive'] as const;
export type StageKnob = (typeof STAGE_KNOBS)[number];

export interface StageNote {
  /** Seconds from the start of the song. */
  t: number;
  end: number;
  midi: number;
  velocity: number;
  /** How far the accent flares, 0 = none. */
  accent: number;
  /** The pitch this note glides from, or null when it does not slide. */
  from: number | null;
}

export interface StageHit {
  t: number;
  drum: StageDrum;
  velocity: number;
}

export interface StageSection {
  t: number;
  end: number;
  /** Same id = the same patterns sounding. Numbered in order of first appearance. */
  id: number;
}

export interface StageTimeline {
  seed: number;
  /** A step at the tempo the song begins with: the unit of what need not follow a change. */
  stepSeconds: number;
  /** Its musical time (#1828): bars, beats and tempo by song step. */
  map: TempoMap;
  /** Steps in a pattern. */
  stepCount: number;
  totalSteps: number;
  /** Seconds. */
  duration: number;
  notes: Record<StageVoice, StageNote[]>;
  hits: Record<StageDrum, StageHit[]>;
  /** `lanes[voice][knob][step]`: normalised 0–1; a step without a value holds the last one. */
  lanes: Record<StageVoice, Record<StageKnob, Float32Array>>;
  words: StageWord[];
  sections: StageSection[];
  flashes: StageFlash[];
}

/** What the timeline reads: the same object the offline render is given, plus the words. */
export interface StageSong {
  audio: StemExportInput;
  /** Sampler bank → what it says; null for a bank with no lyric. */
  phrases: readonly (StagePhrase | null)[];
  seed: number;
}

const LANE_TARGET: Record<StageVoice, string> = { partA: 'synthA', partB: 'synthB', bass2: 'bass2' };
const LOOP_STEPS_MAX = 4096;

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/** Steps after which every track's own loop length is back at its first step. */
export function patternPeriod(input: Pick<StemExportInput, 'stepCount' | 'trackLengths'>): number {
  const stepCount = input.stepCount ?? NUM_STEPS;
  let period = stepCount;
  for (const key of TRACK_KEYS) {
    const length = Math.max(1, input.trackLengths?.[key] ?? stepCount);
    const next = (period / gcd(period, length)) * length;
    if (next <= LOOP_STEPS_MAX) period = next;
  }
  return period;
}

/**
 * The current pattern as a song of one looped clip per track, so pattern mode
 * goes through the same arrangement path (and the same offline render) as a
 * song. Lanes in scope for pattern 0 — what pattern mode plays — are kept on
 * every pass.
 */
export function patternAsSong(input: StemExportInput, steps: number): StemExportInput {
  const clips = TRACK_KEYS.map((track): PatternClip => ({
    id: `stage-${track}`, track, patternSlot: 0, startStep: 0, lengthSteps: steps, loop: true,
  }));
  const trackStorage = {} as StemExportInput['trackStorage'];
  for (const key of TRACK_KEYS) trackStorage[key] = [input.currentPattern[key]];
  return {
    ...input,
    // The map belongs to the song: a pattern plays at one tempo.
    tempoMap: undefined,
    arrangement: { clips, lengthSteps: steps },
    trackStorage,
    automationLanes: input.automationLanes
      ?.filter((lane) => lane.scope !== 'pattern' || lane.patternIndex === 0)
      .map((lane) => ({ ...lane, scope: 'song' as const, timeline: undefined })),
  };
}

/**
 * The voices' accent rule: a velocity above 100 of 127 is accented. The flare
 * grows with how far the note stands out of its own part, so a part played at
 * one velocity throughout does not flare on every step.
 */
function accentOf(velocity: number, mean: number): number {
  if (Math.round(velocity * 127) <= 100) return 0;
  return Math.min(1, Math.max(0.2, 0.35 + (velocity - mean) * 2.5));
}

function voiceNotes(song: StemExportInput, arrangement: Arrangement, voice: StageVoice, steps: ResolvedTimeline, timing: StepTiming): StageNote[] {
  const sequence = steps.sequences[voice].steps;
  const raw: { start: number; length: number; midi: number; velocity: number; slide: boolean }[] = [];
  const chain = song.noteFx?.[voice satisfies NoteFxTrack];
  if (chainIsActive(chain)) {
    const loopLength = trackLoopLength({ stepCount: song.stepCount ?? NUM_STEPS, trackLengths: song.trackLengths ?? {} }, voice);
    const events = renderNoteFxTimeline(sequence, chain, {
      loopLength, passStarts: measurePassStarts(steps.measureStepCounts, loopLength), salt: 0,
    });
    for (const e of events) raw.push({ start: e.start, length: e.length, midi: e.pitch, velocity: e.velocity, slide: e.slide });
  } else {
    sequence.forEach((note, step) => {
      if (!note) return;
      // Pattern storage may hold note names no engine can play; they make no sound and no picture.
      for (const name of [note.note, ...(note.chord ?? [])]) {
        const midi = noteToMidi(name);
        if (midi !== null) raw.push({ start: step, length: note.length ?? 1, midi, velocity: note.velocity ?? 0.8, slide: !!note.slide });
      }
    });
  }
  const mean = raw.reduce((sum, n) => sum + n.velocity, 0) / Math.max(1, raw.length);
  const out: StageNote[] = [];
  let previous: { start: number; midi: number } | null = null;
  for (const n of raw) {
    // A clip boundary cuts the note, as the arrangement player does.
    const clip = clipAt(arrangement, voice, Math.floor(n.start));
    const endStep = Math.min(n.start + n.length, clip ? clip.startStep + clip.lengthSteps : steps.totalSteps);
    const note: StageNote = {
      t: timing.at(n.start),
      end: timing.at(Math.max(n.start + 0.05, endStep)),
      midi: n.midi,
      velocity: n.velocity,
      accent: accentOf(n.velocity, mean),
      // Only a note that follows on closely has something to glide from.
      from: n.slide && previous && n.start - previous.start <= 8 ? previous.midi : null,
    };
    out.push(note);
    previous = n;
  }
  return out;
}

function drumHits(steps: ResolvedTimeline, drum: StageDrum, timing: StepTiming): StageHit[] {
  const out: StageHit[] = [];
  steps.sequences[drum].steps.forEach((note, step) => {
    // An open hat on the step chokes the closed one (`triggerDrums`).
    if (!note || (drum === 'closedHat' && steps.sequences.openHat.steps[step])) return;
    out.push({ t: timing.at(step), drum, velocity: note.velocity ?? 1 });
  });
  return out;
}

const clamp01 = (v: number): number => (v > 0 ? Math.min(1, v) : 0);

/** Where each knob stands before any lane moves it. */
function knobBase(input: StemExportInput, voice: StageVoice, knob: StageKnob): number {
  const { synthA, synthB, bass2 } = input.params;
  const p = voice === 'bass2'
    ? { cutoff: bass2.cutoff, resonance: bass2.resonance, decay: bass2.decay, drive: bass2.drive }
    : (({ filterCutoff, filterResonance, decay, drive }) => ({ cutoff: filterCutoff, resonance: filterResonance, decay, drive }))(voice === 'partA' ? synthA : synthB);
  const scale: Record<StageKnob, number> = { cutoff: 8000, resonance: 20, decay: 2, drive: 1 };
  return clamp01((p[knob] ?? 0) / scale[knob]);
}

/** The knobs step by step: lanes, locks and modulators as they play (an envelope follower, which has to hear the song, stays at rest). */
function laneTracks(input: StemExportInput, arrangement: Arrangement, { totalSteps, sequences }: ResolvedTimeline, timing: StepTiming): StageTimeline['lanes'] {
  const { synthA, synthB, bass2 } = input.params;
  const stepCount = input.stepCount ?? NUM_STEPS;
  const resolved = resolveLaneTimeline(input.automationLanes ?? [], withModulation(withLocks(
    { totalSteps, stepCount, songMode: true, arrangement },
    [
      { target: 'synthA', patch: synthA, sequence: sequences.partA },
      { target: 'synthB', patch: synthB, sequence: sequences.partB },
      { target: 'bass2', patch: bass2, sequence: sequences.bass2 },
    ],
  ), {
    modulation: input.modulation,
    timing,
    stepsPerBar: transportGrid({ stepCount, timeSignature: input.timeSignature ?? DEFAULT_TIME_SIGNATURE }).stepsPerBar,
    noteOn: (track, step) => (track === 'sampler' ? sequences.sampler.some((bank) => !!bank.steps[step]) : !!sequences[track].steps[step]),
    patch: (target) => input.params[target],
    mixer: NEUTRAL_MIXER, // no strip setting is drawn
    pcf: null,
  }));
  const lanes = {} as StageTimeline['lanes'];
  for (const voice of STAGE_VOICES) {
    lanes[voice] = {} as Record<StageKnob, Float32Array>;
    for (const knob of STAGE_KNOBS) {
      const out = new Float32Array(totalSteps);
      let held = knobBase(input, voice, knob);
      for (let step = 0; step < totalSteps; step++) {
        for (const { lane, value } of resolved[step]) {
          if (lane.target === LANE_TARGET[voice] && open303ParamForLane(lane.parameter) === knob) held = value;
        }
        out[step] = held;
      }
      lanes[voice][knob] = out;
    }
  }
  return lanes;
}

/** One section per run of measures in which the same patterns sound. */
function sectionsOf(arrangement: Arrangement, totalSteps: number, stepCount: number, timing: StepTiming): StageSection[] {
  const ids = new Map<string, number>();
  const out: StageSection[] = [];
  for (let step = 0; step < totalSteps; step += stepCount) {
    const sounding = TRACK_KEYS.map((key: TrackKey) => clipAt(arrangement, key, step)?.patternSlot ?? '-').join();
    const id = ids.get(sounding) ?? ids.size;
    ids.set(sounding, id);
    const end = timing.at(Math.min(totalSteps, step + stepCount));
    const last = out[out.length - 1];
    if (last?.id === id) last.end = end;
    else out.push({ t: timing.at(step), end, id });
  }
  return out;
}

/** Build the timeline of `song.audio.arrangement`; use {@link patternAsSong} for a pattern. */
export function buildStageTimeline(song: StageSong): StageTimeline {
  const input = song.audio;
  const arrangement = input.arrangement;
  if (!arrangement || lastClipEnd(arrangement) === 0) throw new Error('STAGE needs an arrangement with at least one clip');
  const stepCount = input.stepCount ?? NUM_STEPS;
  const steps = resolveArrangementTimeline(arrangement, input.trackStorage, { stepCount, trackLengths: input.trackLengths });
  const dt = stepDurationSeconds(input.tempo);
  const map = createTempoMap(input);
  const timing = map.hasTempoEvents ? tempoMapTiming(map) : uniformStepTiming(dt, input.tempo);
  const audible = (key: TrackKey): boolean => input.isTrackAudible?.(key) ?? true;

  const notes = {} as StageTimeline['notes'];
  for (const voice of STAGE_VOICES) notes[voice] = audible(voice) ? voiceNotes(input, arrangement, voice, steps, timing) : [];
  const hits = {} as StageTimeline['hits'];
  for (const drum of STAGE_DRUMS) hits[drum] = audible(drum) ? drumHits(steps, drum, timing) : [];
  const duration = timing.at(steps.totalSteps);

  return {
    seed: song.seed,
    stepSeconds: dt,
    map,
    stepCount,
    totalSteps: steps.totalSteps,
    duration,
    notes,
    hits,
    lanes: laneTracks(input, arrangement, steps, timing),
    words: audible('sampler') ? buildWords(steps.sequences.sampler, song.phrases, timing) : [],
    sections: sectionsOf(arrangement, steps.totalSteps, stepCount, timing),
    flashes: pickFlashes([...hits.kick, ...hits.snare], duration),
  };
}

type Timed = Pick<StageTimeline, 'stepSeconds' | 'map'>;

/** Seconds at which a (fractional) step falls. */
export function secondsAt({ map, stepSeconds }: Timed, step: number): number {
  return map.hasTempoEvents ? map.beatToSeconds(step / STEPS_PER_BEAT) : step * stepSeconds;
}

/** The (fractional) step at `t`. */
export function stepAt({ map, stepSeconds }: Timed, t: number): number {
  return map.hasTempoEvents ? map.secondsToBeat(t) * STEPS_PER_BEAT : t / stepSeconds;
}

export function bpmAt(tl: Timed, t: number): number {
  return tl.map.bpmAt(stepAt(tl, t) / STEPS_PER_BEAT);
}

/** How long a step lasts at `t`. */
export function stepSecondsAt(tl: Timed, t: number): number {
  return tl.map.hasTempoEvents ? stepDurationSeconds(bpmAt(tl, t)) : tl.stepSeconds;
}

/** Index of the last event at or before `t`, or -1. Events are in time order. */
export function lastAt(events: readonly { t: number }[], t: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** A lane at `t`, straight between steps: exact on the step, as the voices get it. */
export function laneAt(tl: StageTimeline, voice: StageVoice, knob: StageKnob, t: number): number {
  const lane = tl.lanes[voice][knob];
  const x = Math.min(lane.length - 1, Math.max(0, stepAt(tl, t)));
  const i = Math.floor(x);
  const next = lane[Math.min(lane.length - 1, i + 1)];
  return lane[i] + (next - lane[i]) * (x - i);
}

/** Seeded noise in [0, 1): the only randomness a scene may use. */
export function stageRandom(tl: Pick<StageTimeline, 'seed'>, ...parts: number[]): number {
  return mixSeed(tl.seed, ...parts) / 0x100000000;
}
