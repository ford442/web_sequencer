/** The four drum tracks for one step; an open hat on the step chokes the closed one. */

import type { DrumSound, HatParams, KickParams, SnareParams } from '../../types';
import { recordE2eDrumHit } from '../../e2e/probe';
import { midiDestination } from '../../midi/noteOut';
import { trackMuteSoloStore } from '../../stores/trackMuteSoloStore';
import { playMidiDrum } from './midiSink';
import type { StepContext } from './stepContext';

export function triggerDrums(ctx: StepContext): void {
    const { audioEngine, pattern, step, time, stepTime, trackStep, currentScale, e2e } = ctx;

    const playDrumIfActive = (trackKey: 'kick' | 'snare' | 'closedHat' | 'openHat', sound: DrumSound, params: KickParams | SnareParams | HatParams) => {
        if (!trackMuteSoloStore.isAudible(trackKey)) return;
        const stepData = pattern[trackKey].steps[trackStep(trackKey)];
        if (stepData && !(stepData.probability !== undefined && Math.random() > stepData.probability)) {
            const destination = midiDestination(trackKey);
            if (destination !== 'internal') playMidiDrum(ctx, trackKey, stepData.velocity ?? 1);
            if (destination !== 'midi') {
                // The step's pan (note editor) rides with its note: per-hit pan.
                const note = stepData.pan !== undefined ? { note: stepData.note, pan: stepData.pan } : stepData.note;
                audioEngine.playDrum(sound, params, time, currentScale, stepTime, note);
            }
            if (e2e) recordE2eDrumHit(trackKey, ctx.laneSongStep ?? -1, step);
        }
    };

    playDrumIfActive('kick', 'kick', ctx.kick);
    playDrumIfActive('snare', 'snare', ctx.snare);
    playDrumIfActive('openHat', 'openHat', ctx.openHat);
    if (!pattern.openHat.steps[trackStep('openHat')]) {
        playDrumIfActive('closedHat', 'closedHat', ctx.closedHat);
    }
}
