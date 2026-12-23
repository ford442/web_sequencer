/** Every sampler bank for one step: note FX or the step's own note, lock-to-sequencer, slides. */

import type { SamplerBankParams } from '../../types';
import { groupSimultaneous } from '../../sequencer/noteFx/chain';
import { trackMuteSoloStore } from '../../stores/trackMuteSoloStore';
import { midiToNote, noteToMidi } from '../../utils/musicTheory';
import { automationValue, fxBucket, fxTime, stepNotes, type StepContext } from './stepContext';

const _bankParamsScratch: Partial<SamplerBankParams> = {};

export function triggerSampler(ctx: StepContext): void {
    const { audioEngine, pattern, time, stepTime, trackStep, currentScale } = ctx;

    // Track-level mute/solo only — per-bank muting is a separate concern.
    // ⚡ Bolt Optimization: Replacing forEach with for loop to prevent closure allocations on hot path
    const samplerAudible = trackMuteSoloStore.isAudible('sampler');
    const samplerStep = trackStep('sampler');
    const buildBankParams = (bankIdx: number, pan: number | undefined) => {
        const voiceParams = ctx.samplerVoiceParams;
        const baseSampler = ctx.sampler[bankIdx];
        const bankParams = Object.assign(_bankParamsScratch, baseSampler);
        bankParams.rootNote = voiceParams.rootNote;
        bankParams.coarseTune = voiceParams.coarseTune;
        bankParams.fineTune = voiceParams.fineTune;
        bankParams.pan = pan ?? voiceParams.pan;
        bankParams.formantShift = voiceParams.formantShift;
        bankParams.attack = voiceParams.attack;
        bankParams.decay = voiceParams.decay;
        bankParams.stretchProfile = voiceParams.stretchProfile;
        bankParams.stretchMode = voiceParams.stretchMode;
        bankParams.lockToSequencer = voiceParams.lockToSequencer;

        // Sampler track automation (filter, volume) from lanes - complements the Voice Designer ramping below
        const sampCutoff = automationValue(ctx, 'sampler', 'filterCutoff');
        if (sampCutoff !== undefined) bankParams.filterCutoff = Math.max(20, sampCutoff * 20000);
        const sampRes = automationValue(ctx, 'sampler', 'filterResonance');
        if (sampRes !== undefined) bankParams.filterResonance = sampRes * 20;
        const sampVol = automationValue(ctx, 'sampler', 'volume');
        if (sampVol !== undefined) bankParams.volume = sampVol;
        return bankParams as SamplerBankParams;
    };
    for (let bankIdx = 0; samplerAudible && bankIdx < pattern.sampler.length; bankIdx++) {
        const seq = pattern.sampler[bankIdx];

        // Note FX: one chain for the sampler track, salted per bank.
        const fx = fxBucket(ctx, 'sampler', `sampler:${bankIdx}`, seq, samplerStep, bankIdx);
        if (fx) {
            for (const group of groupSimultaneous(fx)) {
                const head = group[0];
                const source = seq.steps[head.sourceStep];
                if (!source) continue;
                const notes = group.length === 1 ? midiToNote(head.pitch) : group.map((e) => midiToNote(e.pitch));
                const slideFromMidi = head.slide ? ctx.lastSamplerMidi[bankIdx] : undefined;
                const slideFromFormant = (head.slide || source.slideFormant) ? ctx.lastSamplerFormant[bankIdx] : undefined;
                audioEngine.playSampler(
                    buildBankParams(bankIdx, source.pan),
                    notes,
                    fxTime(ctx, head, samplerStep),
                    head.length,
                    stepTime,
                    { ...source, velocity: head.velocity, microtiming: undefined, retrigger: undefined, slideFromMidi, slideFromFormant },
                    currentScale,
                );
                ctx.lastSamplerMidi[bankIdx] = head.pitch;
                ctx.lastSamplerFormant[bankIdx] = source.formantShift !== undefined ? source.formantShift : (ctx.samplerVoiceParams.formantShift || 0);
            }
            continue;
        }

        const stepData = seq.steps[samplerStep];
        if (!stepData) continue;
        if (stepData.probability !== undefined && Math.random() > stepData.probability) continue;

        const slideFromMidi = stepData.slide ? ctx.lastSamplerMidi[bankIdx] : undefined;
        const slideFromFormant = (stepData.slide || stepData.slideFormant) ? ctx.lastSamplerFormant[bankIdx] : undefined;

        const rawNotes = stepNotes(stepData);

        // Lock to sequencer logic
        let finalNotes = rawNotes;
        const voiceParams = ctx.samplerVoiceParams;
        if (voiceParams.lockToSequencer && typeof rawNotes === 'string') {
            let targetStep = -1;
            let firstActiveStep = -1;
            for (let i = 0; i < seq.steps.length; i++) {
                if (seq.steps[i]) {
                    if (firstActiveStep === -1) firstActiveStep = i;
                    if (i >= samplerStep) {
                        targetStep = i;
                        break;
                    }
                }
            }

            if (targetStep === -1 && firstActiveStep !== -1) {
                targetStep = firstActiveStep;
            }

            if (targetStep !== -1) {
                const targetData = seq.steps[targetStep];
                if (targetData?.note) finalNotes = stepNotes(targetData);
            }
        }

        const bankParams = buildBankParams(bankIdx, stepData.pan);
        audioEngine.playSampler(bankParams, finalNotes, time, stepData.length, stepTime, { ...stepData, slideFromMidi, slideFromFormant }, currentScale);

        const samplerMidi = noteToMidi(stepData.note);
        if (samplerMidi !== null) ctx.lastSamplerMidi[bankIdx] = samplerMidi;
        else delete ctx.lastSamplerMidi[bankIdx]; // no slide source
        ctx.lastSamplerFormant[bankIdx] = stepData.formantShift !== undefined ? stepData.formantShift : (voiceParams.formantShift || 0);
    }
}
