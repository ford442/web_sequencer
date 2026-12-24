/**
 * Step edits as pure functions: intent → next sequence → next pattern.
 *
 * {@link writeStep} is the one place a step changes. The grid
 * (`usePatternHandlers`) and the co-producer (`agent/coproducer/songEdits.ts`)
 * both go through it, so "a long note clears what it covers" and "an edited
 * step is no longer ReBirth's rest" hold for each. Neither input is mutated;
 * committing the result (one undo step, seen by collab) is the caller's.
 */

import type { Note, Pattern, PartSequence, TrackKey } from '../../types';
import { midiToNote, noteToMidi } from '../../utils/musicTheory';
import { dropRests, toggleDrawnRest } from '../../utils/restSteps';
import type { StepEditIntent } from './stepIntent';

/** The note a step clicked on gets. */
export const defaultStepNote = (track: TrackKey): string => (track === 'partB' ? 'C3' : 'C4');

/**
 * `seq` with `note` (or silence) on step `index`. `covers` is how many steps the
 * edit claims: a note longer than one step clears the steps it covers, and every
 * claimed step loses its rest.
 */
export function writeStep(seq: PartSequence, index: number, note: Note | null, covers = 1): PartSequence {
    const steps = [...seq.steps];
    steps[index] = note;
    for (let k = 1; note && k < covers && index + k < steps.length; k++) steps[index + k] = null;
    return dropRests({ ...seq, steps }, index, index + Math.max(1, covers) - 1);
}

/** Fields the grid changes on a note in place. */
export interface StepUpdates {
    length?: number;
    slide?: boolean;
    chord?: string[];
    /** Sampler steps only. */
    sliceIndex?: number;
}

/** `seq` with `updates` on the note at `index`. An empty step stays empty and only loses its rest. */
export function updateStep(seq: PartSequence, index: number, updates: StepUpdates): PartSequence {
    const existing = seq.steps[index];
    if (!existing) return dropRests(seq, index, index + Math.max(1, updates.length ?? 1) - 1);
    const note: Note = { ...existing };
    if (updates.length !== undefined) note.length = updates.length;
    if (updates.slide !== undefined) note.slide = updates.slide;
    if (updates.chord !== undefined) note.chord = updates.chord;
    if (updates.sliceIndex !== undefined) note.sliceIndex = updates.sliceIndex;
    return writeStep(seq, index, note, updates.length);
}

/** `seq` after `intent` on step `index`; `seq` itself when the intent changes nothing. */
export function applyStepIntent(seq: PartSequence, index: number, intent: StepEditIntent, track: TrackKey): PartSequence {
    if (intent === 'toggle-rest') return toggleDrawnRest(seq, index, defaultStepNote(track));
    if (intent === 'add-note') return writeStep(seq, index, { note: defaultStepNote(track), velocity: 1, length: 1, slide: false });

    const step = seq.steps[index];
    if (!step) return seq;
    if (intent === 'toggle-slide') return updateStep(seq, index, { slide: !step.slide });
    if (step.chord && step.chord.length > 0) return updateStep(seq, index, { chord: [] });
    const root = noteToMidi(step.note);
    if (root === null) return seq;
    return updateStep(seq, index, { chord: [midiToNote(root + 4), midiToNote(root + 7)] });
}

/** The sequence `track` plays in `pattern` (of `bank`, on the sampler). */
export function trackSequence(pattern: Pattern, track: TrackKey, bank: number): PartSequence {
    return track === 'sampler' ? pattern.sampler[bank] : pattern[track];
}

/** `pattern` with `track`'s sequence (of `bank`, on the sampler) replaced. */
export function withTrackSequence(pattern: Pattern, track: TrackKey, bank: number, seq: PartSequence): Pattern {
    if (track !== 'sampler') return { ...pattern, [track]: seq };
    const sampler = [...pattern.sampler];
    sampler[bank] = seq;
    return { ...pattern, sampler };
}
