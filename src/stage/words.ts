/** Sampler notes that speak → words, with one phoneme behind every letter. */
import type { StepTiming } from '@/arrangement/stepTiming';
import type { Note, PartSequence } from '@/types';
import type { AlignmentResult } from '@/engines/rubberband/alignment/types';
import { categorizePhoneme, defaultPhonemeDurationWeights, g2pWord, type PhonemeCategory } from '@/engines/rubberband/alignment/g2p';
import { noteToMidi } from '@/utils/musicTheory';

/** What a sampler bank says, and how it is played. */
export interface StagePhrase {
  text: string;
  /** Phoneme times inside the sample, when the bank has been aligned. */
  alignment: AlignmentResult | null;
  /** `stretch` fits the phrase to the note; anything else plays it at `speed`. */
  mode: 'stretch' | 'natural';
  /** The note plays one phoneme, not the phrase. */
  slices: boolean;
  speed: number;
}

export interface StageLetter {
  char: string;
  kind: PhonemeCategory;
  t: number;
  end: number;
}

export interface StageWord {
  t: number;
  end: number;
  letters: StageLetter[];
  /** Semitones from the bank's root (C4): how high the word is sung. */
  pitch: number;
}

/** A slice shows alone; a phrase shows word by word. */
interface PhrasePart {
  chars: { char: string; kind: PhonemeCategory; start: number; end: number }[];
}

/** Seconds per weight unit when a bank has no alignment to say how long it is. */
const GUESSED_UNIT_SECONDS = 0.075;
/** The word stays up this long past its last sound, unless the next one replaces it. */
const HOLD_SECONDS = 0.35;

/** Words of the phrase with each letter on its phoneme; times in sample seconds. */
export function phraseParts(phrase: StagePhrase): { parts: PhrasePart[]; duration: number } {
  const words = phrase.text.trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  // A word g2p cannot read (another script) gets one open sound per letter.
  const phonemes = words.map((word) => {
    const known = g2pWord(word);
    return known.length > 0 ? known : [...word].map(() => 'AH');
  });
  const flat = phonemes.flat();
  let edges: number[];
  const aligned = phrase.alignment?.phonemes.filter((p) => p.end > p.start) ?? [];
  let duration: number;
  if (aligned.length > 0 && phrase.alignment) {
    // The aligner may merge or drop a phoneme; spread its segments over ours.
    duration = phrase.alignment.duration;
    const at = (i: number): number => {
      const x = (i / flat.length) * aligned.length;
      const k = Math.min(aligned.length - 1, Math.floor(x));
      return aligned[k].start + (aligned[k].end - aligned[k].start) * (x - k);
    };
    edges = Array.from({ length: flat.length + 1 }, (_, i) => at(i));
  } else {
    edges = [0];
    for (const w of defaultPhonemeDurationWeights(flat)) edges.push(edges[edges.length - 1] + w * GUESSED_UNIT_SECONDS);
    duration = edges[edges.length - 1];
  }
  let first = 0;
  const parts = words.map((word, w) => {
    const count = phonemes[w].length;
    const letters = [...word.toUpperCase()];
    const chars = letters.map((char, i) => {
      const from = first + (i * count) / letters.length;
      const k = Math.min(flat.length - 1, Math.floor(from));
      return { char, kind: categorizePhoneme(flat[k]), start: edges[k], end: edges[k + 1] };
    });
    first += count;
    return { chars };
  });
  return { parts, duration: Math.max(0.05, duration) };
}

/** The one phoneme a slice note plays: its own index, else its pitch counted from C4. */
function slicePart(parts: PhrasePart[], note: Note, midi: number): PhrasePart | null {
  const starts = [...new Set(parts.flatMap((p) => p.chars.map((c) => c.start)))];
  const start = starts[note.sliceIndex ?? midi - 60];
  if (start === undefined) return null;
  return { chars: parts.flatMap((p) => p.chars).filter((c) => c.start === start) };
}

export function buildWords(
  banks: readonly PartSequence[],
  phrases: readonly (StagePhrase | null)[],
  timing: StepTiming,
): StageWord[] {
  const out: StageWord[] = [];
  banks.forEach((sequence, bank) => {
    const phrase = phrases[bank];
    if (!phrase) return;
    const { parts, duration } = phraseParts(phrase);
    const words: StageWord[] = [];
    sequence.steps.forEach((note, step) => {
      if (!note) return;
      const midi = noteToMidi(note.note) ?? 60;
      const t = timing.at(step);
      // The bank is one voice: a new note takes over from the last.
      for (const word of words) word.end = Math.min(word.end, t);
      const length = timing.span(step, note.length ?? 1);
      const slice = phrase.slices ? slicePart(parts, note, midi) : null;
      if (phrase.slices && !slice) return;
      const from = slice?.chars[0].start ?? 0;
      const span = slice ? slice.chars[0].end - from : duration;
      const scale = phrase.mode === 'stretch' ? length / span : 1 / phrase.speed;
      const spoken = slice ? [slice] : parts;
      spoken.forEach((part, i) => {
        const letters = part.chars.map((c) => ({
          char: c.char, kind: c.kind, t: t + (c.start - from) * scale, end: t + (c.end - from) * scale,
        }));
        const next = spoken[i + 1];
        const last = letters[letters.length - 1].end;
        words.push({ t: letters[0].t, end: next ? t + (next.chars[0].start - from) * scale : last + HOLD_SECONDS, letters, pitch: midi - 60 });
      });
    });
    out.push(...words.filter((w) => w.end > w.t));
  });
  return out.sort((a, b) => a.t - b.t);
}
