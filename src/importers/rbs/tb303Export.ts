/**
 * Hyphon note sequences → ReBirth 16-step TB-303 patterns.
 *
 * The two disagree on where a slide lives (Hyphon marks the note glided *into*,
 * ReBirth the step that glides *out*), on length (ReBirth has no note length:
 * a long note is the same pitch tied over several flagged steps) and on range
 * (a ReBirth step spans C1..C4; the TUNE knob moves that window).
 */
import type { Note, PartSequence, RestStep } from '../../types';
import { noteToMidi } from '../../utils/musicTheory';
import { collapseHyphonStepsTo16 } from './rbsEncoders';
import { TB303_STEP_MAX_MIDI, TB303_STEP_MIN_MIDI } from './rebirthFormat';
import type { Tb303Step } from './types';

const PATTERN_STEPS = 16;
const ACCENT_VELOCITY = 0.9;
/** `Note.timbre` the AI song importer stores for `accent: true`. */
const ACCENT_TIMBRE = 1;
const TUNE_PREFERENCE = [0, 12, -12, ...Array.from({ length: 11 }, (_, i) => [i + 1, -(i + 1)]).flat()];

interface ExportNote {
  step: number;
  length: number;
  midi: number;
  accent: boolean;
  /** Glided into (Hyphon's meaning). */
  slide: boolean;
}

interface ExportRest {
  midi: number;
  accent: boolean;
  slide: boolean;
}

/** One bar of one 303, before it is fitted to ReBirth's steps. */
export interface Tb303Bar {
  notes: ExportNote[];
  /** Imported rest steps (`PartSequence.rests`), by step. */
  rests: (ExportRest | null)[];
}

/** What could not be written as it plays. */
export interface Tb303ExportReport {
  /** Slides with no held note before them to glide from. */
  droppedSlides: number;
  /** Notes moved by octaves into the range a step can hold. */
  foldedNotes: number;
}

/**
 * Read a Hyphon sequence as one ReBirth bar. A 32-step sequence is halved when
 * `collapse32` is set. A note name that does not parse is left out and added to
 * `skipped` (`name → steps`).
 */
export function readTb303Bar(
  seq: PartSequence,
  collapse32: boolean,
  skipped?: Map<string, number>,
): Tb303Bar {
  const halved = collapse32 && seq.steps.length === 32;
  const steps = collapse32 ? collapseHyphonStepsTo16(seq.steps) : seq.steps.slice(0, PATTERN_STEPS);
  const restAt = (index: number): RestStep | null => (seq.rests?.[halved ? index * 2 : index]) ?? null;

  const bar: Tb303Bar = { notes: [], rests: new Array<ExportRest | null>(PATTERN_STEPS).fill(null) };
  for (let step = 0; step < PATTERN_STEPS; step++) {
    const note: Note | null = steps[step] ?? null;
    const midi = note ? noteToMidi(note.note) : null;
    if (note && midi !== null) {
      const length = note.length ?? 1;
      bar.notes.push({
        step,
        length: Math.max(1, halved ? Math.ceil(length / 2) : Math.round(length)),
        midi,
        accent: note.velocity >= ACCENT_VELOCITY || note.timbre === ACCENT_TIMBRE,
        slide: note.slide === true,
      });
      continue;
    }
    if (note) {
      if (skipped && note.note && note.note.trim() !== '') skipped.set(note.note, (skipped.get(note.note) ?? 0) + 1);
      continue;
    }
    const rest = restAt(step);
    const restMidi = rest ? noteToMidi(rest.note) : null;
    if (rest && restMidi !== null) {
      bar.rests[step] = { midi: restMidi, accent: rest.velocity >= ACCENT_VELOCITY, slide: rest.slide === true };
    }
  }
  return bar;
}

/**
 * The TUNE transposition (semitones) for one 303, whose knob is shared by all
 * its patterns: none if every note fits a step's range, else an octave (the
 * pattern still reads in key), else the smallest that fits, else the one that
 * fits the most.
 */
export function chooseTb303Tune(bars: readonly Tb303Bar[]): number {
  const pitches = bars.flatMap((bar) => bar.notes.map((n) => n.midi));
  let best = 0;
  let bestFit = -1;
  for (const tune of TUNE_PREFERENCE) {
    const fit = pitches.filter((m) => m - tune >= TB303_STEP_MIN_MIDI && m - tune <= TB303_STEP_MAX_MIDI).length;
    if (fit === pitches.length) return tune;
    if (fit > bestFit) {
      best = tune;
      bestFit = fit;
    }
  }
  return best;
}

/** True when the bar opens on a note that is glided into from the bar before. */
export function opensWithSlide(bar: Tb303Bar): boolean {
  return bar.notes[0]?.step === 0 && bar.notes[0].slide;
}

/**
 * Write one bar as 16 ReBirth steps.
 *
 * `slideIntoNextBar` says the note that follows this pattern's last step is
 * glided into (for a looping pattern, its own first note).
 */
export function encodeTb303Bar(
  bar: Tb303Bar,
  tune: number,
  slideIntoNextBar: boolean,
  report?: Tb303ExportReport,
): Tb303Step[] {
  const toStep = (index: number, midi: number, accent: boolean, slide: boolean, isRest: boolean): Tb303Step => {
    const stored = midi - tune;
    const octave = Math.floor(stored / 12) - 1;
    const pitchClass = ((stored % 12) + 12) % 12;
    const step: Tb303Step = { index, note: isRest ? -1 : pitchClass, octave, accent, slide, tie: false, gate: 100 };
    if (isRest) step.restPitch = pitchClass;
    return step;
  };

  const out: Tb303Step[] = Array.from({ length: PATTERN_STEPS }, (_, index) => {
    const rest = bar.rests[index];
    return rest
      ? toStep(index, rest.midi, rest.accent, rest.slide, true)
      : { index, note: -1, octave: 2, accent: false, slide: false, tie: false, gate: 100 };
  });

  // A glide into a note after a gap has nothing to glide from, unless the step
  // before it is an imported sliding rest.
  const first = bar.notes[0];
  if (report && first && first.slide && first.step > 0 && !bar.rests[first.step - 1]?.slide) {
    report.droppedSlides++;
  }

  for (let k = 0; k < bar.notes.length; k++) {
    const note = bar.notes[k];
    const next = bar.notes[k + 1];
    const nextStep = next?.step ?? PATTERN_STEPS;
    const end = Math.min(note.step + note.length, nextStep);
    let slidesOn = next ? next.slide : slideIntoNextBar;
    if (slidesOn && end < nextStep) {
      if (report && !bar.rests[nextStep - 1]?.slide) report.droppedSlides++;
      slidesOn = false;
    }
    if (report && (note.midi - tune < TB303_STEP_MIN_MIDI || note.midi - tune > TB303_STEP_MAX_MIDI)) {
      report.foldedNotes++;
    }

    // An imported "flagged step, then rest" keeps its rest: it sounds the same
    // length as tying the note over, and round-trips the rest's pitch.
    const tailRest = end - note.step >= 2 ? bar.rests[end - 1] : null;
    const keepsRest = !!tailRest && (!slidesOn || tailRest.slide);
    const written = keepsRest ? end - 1 : end;
    for (let step = note.step; step < written; step++) {
      const flag = step < written - 1 || keepsRest || slidesOn;
      out[step] = toStep(step, note.midi, note.accent, flag, false);
    }
  }
  return out;
}
