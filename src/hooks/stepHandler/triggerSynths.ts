/** SYNTH A, SYNTH B and BASS 2 for one step: note FX or the step's own note, slides, rests, WAM takeover. */

import type { Bass2Params, Note, PartSequence, SynthParams } from '../../types';
import { getWamHost } from '../../audio/wam';
import { MACRO_AUTOMATION_PARAMS, MACRO_AUTOMATION_TARGETS, isMacroAutomationParam, macroControlValue } from '../../engines/MacroParams';
import { applyInversion } from '../../sequencer/chordInversion';
import { groupSimultaneous } from '../../sequencer/noteFx/chain';
import { trackMuteSoloStore } from '../../stores/trackMuteSoloStore';
import { midiDestination } from '../../midi/noteOut';
import { midiToNote, tunedNoteToFrequency } from '../../utils/musicTheory';
import { sendRestStep, type SynthNoteParams } from '../audioEngine/audioPlayback';
import { playMidiNote } from './midiSink';
import { automationValue, fxBucket, fxTime, knobsAt, noteStepTime, stepNotes, type StepContext } from './stepContext';

type MidiPeek = { seq: PartSequence; tStep: number } | undefined;

export function triggerSynths(ctx: StepContext): void {
    const { audioEngine, pattern, time, stepTime, trackStep, currentScale } = ctx;

    // Build per-step note params from stepData (including Prophecy params).
    // Note: previously `currentScale` was passed here but `SynthNoteParams` has no scale
    // properties — it was never consumed by createPlaySynth. Microtonal slide tracking
    // continues to use `tunedNoteToFrequency` below. VoiceManager handles scale tuning
    // independently when it plays the note string. `timing` is false for note FX
    // events: their start and repeats are already in the event.
    const buildSynthNoteParams = (trackKey: 'partA' | 'partB', stepData: Note, tStep: number, timing: boolean): SynthNoteParams => {
        const noteParams: SynthNoteParams = {};
        if (stepData.velocity !== undefined) noteParams.velocity = stepData.velocity;
        if (stepData.timbre !== undefined) noteParams.timbre = stepData.timbre;
        if (timing && stepData.microtiming !== undefined) noteParams.microtiming = stepData.microtiming;
        if (timing && stepData.retrigger !== undefined) noteParams.retrigger = stepData.retrigger;
        if (stepData.formantShift !== undefined) noteParams.formantShift = stepData.formantShift;
        if (stepData.reverbSend !== undefined) noteParams.reverbSend = stepData.reverbSend;
        if (stepData.reverbType !== undefined) noteParams.reverbType = stepData.reverbType;
        if (stepData.delaySend !== undefined) noteParams.delaySend = stepData.delaySend;
        if (stepData.vowel !== undefined) noteParams.vowel = stepData.vowel;
        if (stepData.portamento !== undefined) noteParams.portamento = stepData.portamento;
        if (stepData.drive !== undefined) noteParams.drive = stepData.drive;
        // Apply per-lane automation overrides for prophecy params
        const automation = pattern[trackKey]?.automation;
        const autoVowel = automation?.['vowel']?.[tStep];
        if (autoVowel !== undefined && autoVowel !== null) noteParams.vowel = autoVowel;
        const autoPortamento = automation?.['portamento']?.[tStep];
        if (autoPortamento !== undefined && autoPortamento !== null) noteParams.portamento = autoPortamento;
        const autoFormantShift = automation?.['formantShift']?.[tStep];
        if (autoFormantShift !== undefined && autoFormantShift !== null) noteParams.formantShift = autoFormantShift;
        // Macro knob lanes drawn per step: that step's notes play with them
        // (the next step without a value hears the knob again).
        for (let i = 0; i < MACRO_AUTOMATION_PARAMS.length; i++) {
            const lane = MACRO_AUTOMATION_PARAMS[i];
            const v = automation?.[lane]?.[tStep];
            if (v === undefined || v === null) continue;
            (noteParams.macro ??= {})[MACRO_AUTOMATION_TARGETS[lane].field] = macroControlValue(lane, v);
        }

        // Unified automation lanes (recorded + imported RBS) for filter cutoff/resonance on this synth track
        // These override per-step; values are already 0-1 normalized (playSynth scales to Hz/Q)
        const targetForLane: 'synthA' | 'synthB' = trackKey === 'partA' ? 'synthA' : 'synthB';
        const cutoffVal = automationValue(ctx, targetForLane, 'filterCutoff');
        if (cutoffVal !== undefined) noteParams.filterCutoff = cutoffVal;
        const resVal = automationValue(ctx, targetForLane, 'filterResonance');
        if (resVal !== undefined) noteParams.filterResonance = resVal;
        const driveVal = automationValue(ctx, targetForLane, 'drive');
        if (driveVal !== undefined) noteParams.drive = driveVal;
        // Macro locks go over the drawn per-step lanes above.
        const locks = ctx.locks[trackKey];
        for (const param in locks) {
            if (isMacroAutomationParam(param)) (noteParams.macro ??= {})[MACRO_AUTOMATION_TARGETS[param].field] = macroControlValue(param, locks[param]);
        }
        // So do the modulators, over a knob, a lane or a lock alike.
        if (ctx.modulation?.layer.movesTarget(targetForLane)) {
            for (const param of MACRO_AUTOMATION_PARAMS) {
                if (!ctx.modulation.layer.moves(targetForLane, param)) continue;
                const value = automationValue(ctx, targetForLane, param);
                if (value !== undefined) (noteParams.macro ??= {})[MACRO_AUTOMATION_TARGETS[param].field] = macroControlValue(param, value);
            }
        }
        const at = knobsAt(ctx, trackKey);
        if (at !== undefined) noteParams.knobsAt = at;
        noteParams.volumeAt = time;
        return noteParams;
    };

    // The same note for external gear (#1798). True when the track is MIDI only.
    const sendMidi = (
        track: 'partA' | 'partB' | 'bass2',
        notes: string | string[],
        at: number,
        lengthSteps: number | undefined,
        noteParams: SynthNoteParams,
        slide: boolean | undefined,
        peek: MidiPeek,
    ): boolean => {
        const destination = midiDestination(track);
        if (destination === 'internal') return false;
        playMidiNote(ctx, {
            track, voice: track, notes, at, lengthSteps, slide, peek,
            velocity: noteParams.velocity ?? 0.8,
            microtiming: noteParams.microtiming,
            retrigger: noteParams.retrigger,
        });
        return destination === 'midi';
    };

    const playSynthNotes = (
        trackKey: 'partA' | 'partB',
        params: SynthParams,
        notes: string | string[],
        at: number,
        lengthSteps: number | undefined,
        velocity: number,
        slideFrom: number | undefined,
        noteParams: SynthNoteParams,
        slide: boolean | undefined,
        peek: MidiPeek,
    ) => {
        if (sendMidi(trackKey, notes, at, lengthSteps, noteParams, slide, peek)) return;
        const wamHost = getWamHost();
        if (wamHost?.takesOverTrack(trackKey)) {
            wamHost.scheduleTrackNotes(trackKey, notes, at, (lengthSteps ?? 1) * noteStepTime(ctx, lengthSteps), velocity);
        } else {
            audioEngine.playSynth(params, notes, at, lengthSteps, noteStepTime(ctx, lengthSteps), slideFrom, trackKey, currentScale, noteParams);
        }
    };

    const triggerSynth = (trackKey: 'partA' | 'partB', params: SynthParams) => {
        if (!trackMuteSoloStore.isAudible(trackKey)) return;
        const tStep = trackStep(trackKey);
        const seq = pattern[trackKey];

        const fx = fxBucket(ctx, trackKey, trackKey, seq, tStep, 0);
        if (fx) {
            const groups = groupSimultaneous(fx);
            for (const group of groups) {
                const head = group[0];
                const source = seq.steps[head.sourceStep];
                if (!source) continue;
                const notes = group.length === 1 ? midiToNote(head.pitch) : group.map((e) => midiToNote(e.pitch));
                const noteParams = buildSynthNoteParams(trackKey, source, head.sourceStep, false);
                noteParams.velocity = head.velocity;
                const slideFrom = head.slide && ctx.lastFreq[trackKey] > 0 ? ctx.lastFreq[trackKey] : undefined;
                const peek = group === groups[groups.length - 1] ? { seq, tStep } : undefined;
                playSynthNotes(trackKey, params, notes, fxTime(ctx, head, tStep), head.length, head.velocity, slideFrom, noteParams, head.slide, peek);
                ctx.lastFreq[trackKey] = tunedNoteToFrequency(midiToNote(head.pitch), currentScale) ?? 0;
            }
            return;
        }

        const stepData = seq.steps[tStep];
        if (!stepData) return void (seq.rests && midiDestination(trackKey) !== 'midi' && sendRestStep(audioEngine, trackKey, seq, tStep, time, stepTime, getWamHost(), () => params, (n) => buildSynthNoteParams(trackKey, n, tStep, false)));

        if (stepData.probability !== undefined && Math.random() > stepData.probability) return;

        const rawNotes = stepNotes(stepData);
        const invVal = pattern[trackKey].automation?.['chordInversion']?.[tStep] ?? 0;
        const notes = invVal > 0 ? applyInversion(rawNotes, invVal) : rawNotes;

        const slideFrom = stepData.slide && ctx.lastFreq[trackKey] > 0
            ? ctx.lastFreq[trackKey]
            : undefined;

        const noteParams = buildSynthNoteParams(trackKey, stepData, tStep, true);
        playSynthNotes(trackKey, params, notes, time, stepData.length, stepData.velocity ?? 1, slideFrom, noteParams, stepData.slide, { seq, tStep });

        // Update last frequency for future slides (0 = no slide source)
        ctx.lastFreq[trackKey] = tunedNoteToFrequency(stepData.note, currentScale) ?? 0;
    };

    // === Bass 2 (TB-303) ===
    const bass2SynthParams = (lengthSteps: number): SynthParams => ({
        waveform: ctx.bass2.waveform,
        pitch: ctx.bass2.pitch,
        filterCutoff: ctx.bass2.cutoff,
        filterResonance: ctx.bass2.resonance,
        filterMode: ctx.bass2.filterMode,
        attack: 0.01,
        decay: ctx.bass2.decay,
        sustain: 0,
        release: 0.1,
        length: lengthSteps * noteStepTime(ctx, lengthSteps),
        volume: ctx.bass2.volume,
        delayTime: 0,
        delayFeedback: 0,
        delayMix: 0,
        drive: ctx.bass2.drive ?? 0,
    });

    // Bass2 filter automation from unified lanes (RBS tb303Bcutoff etc maps to bass2)
    const bass2NoteParamsFor = (stepData: Note): SynthNoteParams => {
        const bass2NoteParams: SynthNoteParams = {};
        if (stepData.drive !== undefined) bass2NoteParams.drive = stepData.drive;
        const b2Cutoff = automationValue(ctx, 'bass2', 'filterCutoff');
        if (b2Cutoff !== undefined) bass2NoteParams.filterCutoff = b2Cutoff;
        const b2Res = automationValue(ctx, 'bass2', 'filterResonance');
        if (b2Res !== undefined) bass2NoteParams.filterResonance = b2Res;
        const b2Drive = automationValue(ctx, 'bass2', 'drive');
        if (b2Drive !== undefined) bass2NoteParams.drive = b2Drive;
        return bass2NoteParams;
    };

    // Only Open303Manager takes BASS 2 params; the other 303 engines skip them.
    const applyBass2Params = () =>
        (audioEngine.open303Engine as { applyBass2Params?: (p: Bass2Params, audioTime?: number, volumeAt?: number) => void } | null | undefined)?.applyBass2Params?.(ctx.bass2, knobsAt(ctx, 'bass2'), time);

    const playBass2Notes = (notes: string | string[], at: number, lengthSteps: number | undefined, velocity: number, noteParams: SynthNoteParams, slide: boolean | undefined, peek: MidiPeek) => {
        // The built-in BASS 2 voice takes no slide or per-step velocity on a plain step; external gear gets both.
        if (sendMidi('bass2', notes, at, lengthSteps, { ...noteParams, velocity }, slide, peek)) return;
        const wamBass = getWamHost();
        if (wamBass?.takesOverTrack('bass2')) {
            wamBass.scheduleTrackNotes('bass2', notes, at, (lengthSteps ?? 1) * noteStepTime(ctx, lengthSteps), velocity);
        } else {
            const hasParams = noteParams.drive !== undefined || noteParams.filterCutoff !== undefined
                || noteParams.filterResonance !== undefined || noteParams.velocity !== undefined;
            audioEngine.playSynth(bass2SynthParams(lengthSteps ?? 1), notes, at, lengthSteps, noteStepTime(ctx, lengthSteps), undefined, 'bass2', currentScale, hasParams ? noteParams : undefined);
        }
    };

    const triggerBass2 = () => {
        if (!trackMuteSoloStore.isAudible('bass2')) return;
        const tStep = trackStep('bass2');

        const fx = fxBucket(ctx, 'bass2', 'bass2', pattern.bass2, tStep, 0);
        if (fx) {
            if (fx.length > 0) applyBass2Params();
            const groups = groupSimultaneous(fx);
            for (const group of groups) {
                const head = group[0];
                const source = pattern.bass2.steps[head.sourceStep];
                if (!source) continue;
                const notes = group.length === 1 ? midiToNote(head.pitch) : group.map((e) => midiToNote(e.pitch));
                // FX events carry their own velocity (ratchet decay, humanize).
                const noteParams = bass2NoteParamsFor(source);
                noteParams.velocity = head.velocity;
                const peek = group === groups[groups.length - 1] ? { seq: pattern.bass2, tStep } : undefined;
                playBass2Notes(notes, fxTime(ctx, head, tStep), head.length, head.velocity, noteParams, head.slide, peek);
            }
            return;
        }

        const stepData = pattern.bass2.steps[tStep];
        if (!stepData) return void (pattern.bass2.rests && midiDestination('bass2') !== 'midi' && sendRestStep(audioEngine, 'bass2', pattern.bass2, tStep, time, stepTime, getWamHost(), (len) => (applyBass2Params(), bass2SynthParams(len)), bass2NoteParamsFor));
        if (stepData.probability !== undefined && Math.random() > stepData.probability) return;

        const rawNotes = stepNotes(stepData);
        const invVal = pattern.bass2.automation?.['chordInversion']?.[tStep] ?? 0;
        const notes = invVal > 0 ? applyInversion(rawNotes, invVal) : rawNotes;

        applyBass2Params();

        playBass2Notes(notes, time, stepData.length, stepData.velocity ?? 1, bass2NoteParamsFor(stepData), stepData.slide, { seq: pattern.bass2, tStep });
    };

    triggerSynth('partA', ctx.synthA);
    triggerSynth('partB', ctx.synthB);
    triggerBass2();
}
