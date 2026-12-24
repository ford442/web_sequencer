/**
 * What a gesture on a sequencer step means: gesture → intent, with no DOM, no
 * store and no pattern write. `stepEdits.ts` turns an intent into the edit.
 *
 * Every input device ends up as one of these gestures: `SvgStep` reports a
 * mouse press or Enter / Space with its modifiers, and `TouchStepGesture` a tap
 * (a press without modifiers) or a long-press (Alt + press). A swipe or a second
 * finger never reaches a step's toggle, so it has no intent.
 */

import type { TrackKey } from '../../types';
import { isRestTrack } from '../../utils/restSteps';

/** The part of a pointer / keyboard event a step press is read from. */
export interface StepPress {
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
}

/** The step under the gesture. */
export interface StepTarget {
    track: TrackKey;
    /** The step has a note (a ReBirth rest is not one). */
    hasNote: boolean;
    /** The surface can open the phoneme painter on sampler notes. */
    canPaintPhonemes?: boolean;
}

export type StepIntent =
    /** Put the track's default note on an empty step. */
    | 'add-note'
    /** Select the step's note. */
    | 'select'
    | 'toggle-slide'
    /** Give the note a major triad, or take its chord off. */
    | 'toggle-chord'
    /** Draw a ReBirth rest on an empty 303 step, or take it off. */
    | 'toggle-rest'
    /** Open the phoneme painter on a sampler note. */
    | 'paint-phonemes'
    | 'none';

/** The intents that change the pattern (the others are the UI's to carry out). */
export type StepEditIntent = Exclude<StepIntent, 'select' | 'paint-phonemes' | 'none'>;

export function stepIntent(press: StepPress, target: StepTarget): StepIntent {
    const { track, hasNote } = target;
    if (press.altKey) {
        if (!hasNote) return isRestTrack(track) ? 'toggle-rest' : 'none';
        return track === 'sampler' && target.canPaintPhonemes ? 'paint-phonemes' : 'toggle-slide';
    }
    if (press.ctrlKey || press.metaKey) return hasNote ? 'toggle-chord' : 'none';
    return hasNote ? 'select' : 'add-note';
}
