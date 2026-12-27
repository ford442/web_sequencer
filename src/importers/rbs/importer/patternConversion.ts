import type { RawRbsData, Tb303Step } from '../types';
import type { Pattern, PartSequence, Note, RestStep } from '../../../types';
import { midiToNote } from '../../../utils/musicTheory';
import type { ImporterContext } from './importerContext';
import { isValidStepCount } from '../../../utils/songMeter';
import { tuneToSemitones } from '../rebirthFormat';

/**
 * Hyphon pattern length for an RBS import: 32 when `expandTo32Steps` is on,
 * otherwise the file's own pattern length (16 for every ReBirth file).
 */
export function rbsImportStepCount(ctx: ImporterContext, raw: RawRbsData): number {
  if (ctx.options.expandTo32Steps) return 32;
  return isValidStepCount(raw.project.patternLength) ? raw.project.patternLength : 16;
}

/** Get default note for drum type. */
function getDefaultDrumNote(drumType: string): string {
  switch (drumType) {
    case 'kick': return 'C2';
    case 'snare': return 'D2';
    case 'closedHat': return 'F#2';
    case 'openHat': return 'A#2';
    default: return 'C3';
  }
}

/**
 * Velocities of an imported 303 note. Both 303 voices accent above MIDI 100 of
 * 127, so a plain note has to stay under that.
 */
export const RBS_PLAIN_VELOCITY = 0.75;
export const RBS_ACCENT_VELOCITY = 1.0;

/** MIDI note of a step's `note`/`octave`, moved by the TUNE knob. */
function stepMidi(octave: number, pitchClass: number, transpose: number): number {
  return (octave + 1) * 12 + pitchClass + transpose;
}

/**
 * A DEVL rest step (one with a kept pitch byte) as the rest the openrb-338
 * voice replays: the pitch with the step's transpose, the accent as a note's
 * velocity, and its note-off `length` steps later (half a ReBirth step).
 * Null for a note, a tie, or a rest with no pitch (legacy format).
 */
function restStepFor(step: Tb303Step, transpose: number, length: number): RestStep | null {
  if (step.note !== -1 || step.tie || step.restPitch === undefined) return null;
  const rest: RestStep = {
    note: midiToNote(stepMidi(step.octave, step.restPitch % 12, transpose)),
    velocity: step.accent ? RBS_ACCENT_VELOCITY : RBS_PLAIN_VELOCITY,
    length,
  };
  // A sliding rest (divergence 3): kept only when set, so other rests are unchanged.
  if (step.slide) rest.slide = true;
  return rest;
}

/** One sounding note of a ReBirth pattern. */
interface Tb303Note {
  /** First step. */
  start: number;
  /** Steps it covers, tied steps included. */
  steps: number;
  accent: boolean;
  /** Glided into from the step before (ReBirth flags that step, Hyphon the note landed on). */
  slidInto: boolean;
  /** Its last step slides onwards, so it is held past its own end. */
  slidesOn: boolean;
  /** The step after it is a note (the one a slide lands on). */
  landsOnNote: boolean;
  source: Tb303Step;
}

/**
 * Read a ReBirth pattern as notes. A step flagged slide runs into the next: the
 * same pitch and accent makes the two one longer note (ReBirth's tie), anything
 * else is a glide. The pattern loops, so the last step can slide into the first.
 */
function readTb303Notes(steps: Tb303Step[]): Tb303Note[] {
  const isNote = (s: Tb303Step | undefined) => !!s && s.note >= 0 && !s.tie;
  const notes: Tb303Note[] = [];

  for (let i = 0; i < steps.length; i++) {
    const source = steps[i];
    if (!isNote(source)) continue;

    let end = i;
    let last = source;
    for (let next = steps[end + 1]; next; next = steps[end + 1]) {
      const tied =
        next.tie ||
        (last.slide && isNote(next) && next.note === source.note &&
          next.octave === source.octave && next.accent === source.accent);
      if (!tied) break;
      if (!next.tie) last = next;
      end++;
    }

    const before = i > 0 ? steps[i - 1] : steps[steps.length - 1];
    notes.push({
      start: i,
      steps: end - i + 1,
      accent: source.accent,
      slidInto: before.slide && !before.tie,
      slidesOn: last.slide,
      landsOnNote: isNote(steps[(end + 1) % steps.length]),
      source,
    });
    i = end;
  }
  return notes;
}

/** `rests` for a part sequence: omitted when there is none, so a song without them is unchanged. */
function withRests(seq: PartSequence, rests: (RestStep | null)[]): PartSequence {
  return rests.some((r) => r !== null) ? { ...seq, rests } : seq;
}

function countStats(ctx: ImporterContext, steps: Tb303Step[]): void {
  for (const step of steps) {
    if (step.tie) ctx.stepStats.tieCount++;
    if (step.note < 0) continue;
    if (step.slide) ctx.stepStats.slideCount++;
    if (step.accent) ctx.stepStats.accentCount++;
  }
}

/**
 * Convert TB-303 pattern steps to Hyphon PartSequence. A note that slides on is
 * one step longer than it sounds in ReBirth, so it is still held when the note
 * it glides into starts.
 */
export function convertTb303ToPartSequence(
  ctx: ImporterContext,
  tb303: { steps: Tb303Step[]; tune?: number },
  numSteps: number,
  _isBassTrack: boolean,
): PartSequence {
  const steps: (Note | null)[] = Array<Note | null>(numSteps).fill(null);
  const rests = new Array<RestStep | null>(numSteps).fill(null);
  const transpose = tuneToSemitones(tb303.tune ?? 64);

  for (let i = 0; i < tb303.steps.length && i < numSteps; i++) {
    rests[i] = restStepFor(tb303.steps[i], transpose, 0.5);
  }

  for (const note of readTb303Notes(tb303.steps.slice(0, numSteps))) {
    steps[note.start] = {
      note: midiToNote(stepMidi(note.source.octave, note.source.note, transpose)),
      velocity: note.accent ? RBS_ACCENT_VELOCITY : RBS_PLAIN_VELOCITY,
      length: note.steps + (note.slidesOn ? 1 : 0),
      slide: note.slidInto,
      timbre: 0.5,
    };
  }

  if (numSteps === 32 && tb303.steps.length === 16) {
    for (let i = 16; i < 32; i++) {
      const sourceStep = steps[i - 16];
      if (sourceStep) {
        steps[i] = { ...sourceStep };
      }
      const sourceRest = rests[i - 16];
      if (sourceRest) rests[i] = { ...sourceRest };
    }
  }

  countStats(ctx, tb303.steps.slice(0, numSteps));
  ctx.stepStats.totalSteps += steps.length;
  return withRests({ steps }, rests);
}

/** Expand 16-step RBS pattern to 32-step Hyphon pattern. */
export function expandPattern16To32(
  ctx: ImporterContext,
  steps16: Tb303Step[],
  _isBassTrack: boolean,
  tune = 64,
): PartSequence {
  const steps32: (Note | null)[] = Array<Note | null>(32).fill(null);
  const rests32 = new Array<RestStep | null>(32).fill(null);
  const transpose = tuneToSemitones(tune);

  for (let i = 0; i < 16; i++) {
    // Half a ReBirth step is one step at the doubled resolution.
    rests32[i * 2] = restStepFor(steps16[i], transpose, 1);
  }

  for (const note of readTb303Notes(steps16.slice(0, 16))) {
    // A plain note is one sub-step; tied or sliding ones fill their steps.
    const held = note.steps > 1 || note.slidesOn;
    steps32[note.start * 2] = {
      note: midiToNote(stepMidi(note.source.octave, note.source.note, transpose)),
      velocity: note.accent ? RBS_ACCENT_VELOCITY : RBS_PLAIN_VELOCITY,
      // ReBirth holds a slide with nowhere to land about one sub-step longer.
      length: held ? note.steps * 2 + (note.slidesOn && !note.landsOnNote ? 1 : 0) : 1,
      slide: note.slidInto,
      timbre: 0.5,
    };
  }

  countStats(ctx, steps16.slice(0, 16));
  ctx.stepStats.totalSteps += 32;
  return withRests({ steps: steps32 }, rests32);
}

/** Convert drum pattern boolean array to PartSequence. */
export function convertDrumPattern(
  drumSteps: boolean[],
  numSteps: number,
  drumType: 'kick' | 'snare' | 'closedHat' | 'openHat',
): PartSequence {
  const steps: (Note | null)[] = Array<Note | null>(numSteps).fill(null);
  const defaultNote = getDefaultDrumNote(drumType);

  for (let i = 0; i < drumSteps.length && i < numSteps; i++) {
    if (drumSteps[i]) {
      steps[i] = {
        note: defaultNote,
        velocity: 1.0,
        length: 1,
        timbre: 0.5,
      };
    }
  }

  if (numSteps === 32 && drumSteps.length === 16) {
    for (let i = 16; i < 32; i++) {
      const sourceStep = steps[i - 16];
      if (sourceStep) {
        steps[i] = { ...sourceStep };
      }
    }
  }

  return { steps };
}

/** Convert RBS patterns to Hyphon Pattern. */
export function convertPattern(ctx: ImporterContext, raw: RawRbsData, _warnings: string[]): Pattern {
  const numSteps = rbsImportStepCount(ctx, raw);
  const isExpansion = numSteps === 32 && raw.project.patternLength === 16;

  let partA: PartSequence;
  if (isExpansion) {
    partA = expandPattern16To32(
      ctx,
      raw.tb303PatternA.steps,
      ctx.options.tb303ATarget === 'bass2',
      raw.tb303PatternA.tune,
    );
  } else {
    partA = convertTb303ToPartSequence(
      ctx,
      raw.tb303PatternA,
      numSteps,
      ctx.options.tb303ATarget === 'bass2',
    );
  }

  let partB: PartSequence;
  if (isExpansion) {
    partB = expandPattern16To32(
      ctx,
      raw.tb303PatternB.steps,
      ctx.options.tb303BTarget === 'bass2',
      raw.tb303PatternB.tune,
    );
  } else {
    partB = convertTb303ToPartSequence(
      ctx,
      raw.tb303PatternB,
      numSteps,
      ctx.options.tb303BTarget === 'bass2',
    );
  }

  const kick = convertDrumPattern(raw.drums.kick, numSteps, 'kick');
  const snare = convertDrumPattern(raw.drums.snare, numSteps, 'snare');
  const closedHat = convertDrumPattern(raw.drums.closedHat, numSteps, 'closedHat');
  const openHat = convertDrumPattern(raw.drums.openHat, numSteps, 'openHat');

  const pattern: Pattern = {
    partA,
    partB,
    bass2: ctx.options.tb303ATarget === 'bass2' ? partA :
      ctx.options.tb303BTarget === 'bass2' ? partB :
        { steps: Array<Note | null>(numSteps).fill(null) },
    kick,
    snare,
    closedHat,
    openHat,
    sampler: Array(8).fill(null).map(() => ({ steps: Array(numSteps).fill(null) })),
  };

  return pattern;
}
