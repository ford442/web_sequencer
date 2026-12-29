/**
 * MIDI note output for one step (#1798). The stages next to this file call it
 * with what they are about to ask the internal engine to play, so note FX,
 * mute / solo, probability, ratchets, swing and microtiming are already in it.
 */

import { TRACK_KEYS } from '../../constants';
import type { TrackKey } from '../../constants/appDefaults';
import { midiDestination, midiNoteOut } from '../../midi/noteOut';
import { TRACK_CC_TARGET, laneAlias } from '../../midi/noteOut/routing';
import { automationStore } from '../../stores/automationStore';
import { midiOutStore } from '../../stores/midiOutStore';
import type { PartSequence } from '../../types';
import { noteToMidi } from '../../utils/musicTheory';
import { trackLoopLength } from '../../utils/songMeter';
import { automationValue, noteStepTime, type StepContext } from './stepContext';

/** A drum hit has no length of its own. */
const DRUM_GATE_SEC = 0.05;

export interface MidiStepNote {
    track: TrackKey;
    /** The track, or `sampler:<bank>`. */
    voice: string;
    notes: string | string[];
    /** Audio time before microtiming. */
    at: number;
    lengthSteps: number | undefined;
    velocity: number;
    microtiming?: number;
    retrigger?: number;
    slide?: boolean;
    /** The sequence being played, to see whether the next note slides out of this one. */
    peek?: { seq: PartSequence; tStep: number };
}

export function playMidiNote(ctx: StepContext, n: MidiStepNote): void {
    const names = Array.isArray(n.notes) ? n.notes : [n.notes];
    const pitches: number[] = [];
    for (let i = 0; i < names.length; i++) {
        const midi = noteToMidi(names[i]);
        if (midi !== null) pitches.push(midi);
    }
    if (pitches.length === 0) return;

    const { meter } = ctx;
    const stepTime = noteStepTime(ctx, n.lengthSteps);
    const time = n.at + (n.microtiming ? n.microtiming * stepTime : 0);
    const retrigger = Math.max(1, Math.floor(n.retrigger || 1));
    const lengthSteps = n.lengthSteps ?? 1;
    const duration = (lengthSteps * stepTime) / retrigger;

    let holdUntil: number | undefined;
    if (n.peek) {
        const loop = Math.max(1, trackLoopLength(meter, n.track));
        const next = (n.peek.tStep + Math.max(1, Math.floor(lengthSteps))) % loop;
        if (n.peek.seq.steps[next]?.slide) holdUntil = time + (lengthSteps + 1) * stepTime;
    }

    for (let i = 0; i < retrigger; i++) {
        midiNoteOut.play({
            track: n.track,
            voice: n.voice,
            pitches,
            velocity: n.velocity,
            time: time + i * duration,
            duration,
            slide: i === 0 && n.slide,
            holdUntil: i === retrigger - 1 ? holdUntil : undefined,
        });
    }
}

export function playMidiDrum(ctx: StepContext, track: TrackKey, velocity: number): void {
    midiNoteOut.play({
        track,
        voice: track,
        pitches: [],
        velocity,
        time: ctx.time,
        duration: Math.min(ctx.stepTime / 2, DRUM_GATE_SEC),
    });
}

/** Before the step's notes: tie the clock to the context, release tracks whose pattern changed. */
export function midiBeginStep(ctx: StepContext, source: (track: TrackKey) => string): void {
    if (!midiOutStore.active) return;
    midiNoteOut.sync(ctx.audioEngine.context);
    for (let i = 0; i < TRACK_KEYS.length; i++) {
        const track = TRACK_KEYS[i];
        if (midiDestination(track) !== 'internal') midiNoteOut.setSource(track, source(track), ctx.time);
    }
}

/** Automation lanes on parameters mapped to a CC. */
export function midiLaneCcs(ctx: StepContext): void {
    if (!midiOutStore.active || !automationStore.getState().playbackEnabled) return;
    const { routes } = midiOutStore.getSnapshot();
    for (let i = 0; i < TRACK_KEYS.length; i++) {
        const track = TRACK_KEYS[i];
        const { destination, ccs } = routes[track];
        if (destination === 'internal') continue;
        for (let j = 0; j < ccs.length; j++) {
            const { param } = ccs[j];
            const target = TRACK_CC_TARGET[track];
            const alias = laneAlias(track, param);
            const value = automationValue(ctx, target, param)
                ?? (alias === undefined ? undefined : automationValue(ctx, target, alias));
            if (value !== undefined) midiNoteOut.cc(track, param, value, ctx.time);
        }
    }
}
