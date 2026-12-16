import type { SingingVoice } from "../../../engines/SingingVoice";
import { noteToMidi } from "../../../utils/musicTheory";
import { getSyncedSeconds, getSyncedLfoHz } from "../syncUtils";
import { tunedNoteToFrequency } from "../../../utils/musicTheory";
import { makeDistortionCurve } from "../distortion";
import { resolveExpressiveness } from "./expressiveness";
import { releaseStretchFxRouting, wireStretchFxRouting } from "./samplerStretchFx";
import { performanceBudget } from "../../../utils/performanceBudget";
import type { PlaySamplerVoiceFn, SamplerPlaybackRefs } from "./types";
import type { ConcatenativeHybrid } from "../../../engines/rubberband/ConcatenativeHybrid";
import { connectVowelCrossfade, planVowelLayer, type VowelLayerRole } from "./vowelLayer";

/** `context` is the live AudioContext, or the OfflineAudioContext of a vocal freeze. */
export function createPlaySamplerVoice(
  context: BaseAudioContext,
  tempo: number,
  refs: SamplerPlaybackRefs,
  vowelHybrid: () => ConcatenativeHybrid | null = () => null,
): PlaySamplerVoiceFn {
  return (
    params,
    note,
    time,
    durationSteps = 1,
    stepTime = 0.2,
    noteParams,
    pitchOffsetSemitones = 0,
    tuning,
  ) => {
    const multisampleBank = refs.multisampleBanksRef.current.get(params.sampleName);
    const legacyBuffer = refs.loadedSampleBuffersRef.current.get(params.sampleName);
    const buffer = multisampleBank?.baseBuffer || legacyBuffer;

    if (!buffer || !refs.masterSaturationRef.current) return;

    // Apply Microtiming
    const actualTime = time + (noteParams?.microtiming ? noteParams.microtiming * stepTime : 0);

    // Retrigger Logic
    const retrigger = Math.max(1, Math.floor(noteParams?.retrigger || 1));
    const subDurationSteps = durationSteps / retrigger;

    // --- GLITCH LOGIC START ---
    const shouldGlitch = retrigger === 1 && (params.glitchChance || 0) > 0 && Math.random() < (params.glitchChance || 0);
    // --- GLITCH LOGIC END ---

    // Handle Polyphony (Chords)
    const notes = Array.isArray(note) ? note : [note];

    // Performance: Hoist expressive config resolution to avoid recalculating per note/retrigger.
    const expressiveConfig = resolveExpressiveness(params);

    // --- HOISTED PARAMETERS START ---
    const pConsonantClarity = noteParams?.consonantClarity ?? params.consonantClarity ?? 0;
    const pConsonantSaturation = noteParams?.consonantSaturation ?? params.consonantSaturation ?? 0;
    // Vocoder Mix
    const vocoderMix = noteParams?.vocoderMix ?? params.vocoderMix ?? 0;
    const pVocoderFormantShift = noteParams?.vocoderFormantShift ?? params.formantShift ?? 0;
    const pVocoderPreservation = noteParams?.vocoderPreservation ?? 1.0;
    const pVocoderAttack = noteParams?.vocoderAttack ?? 0.01;
    const pVocoderRelease = noteParams?.vocoderRelease ?? 0.05;
    const pGrainPanSpreadOuter = noteParams?.spectralPanDepth !== undefined ? noteParams.spectralPanDepth : params.spectralPanDepth;

    // Spectral Panning
    const spectralPanRate = noteParams?.spectralPanRate !== undefined ? noteParams.spectralPanRate : params.spectralPanRate;
    const spectralPanDepth = noteParams?.spectralPanDepth !== undefined ? noteParams.spectralPanDepth : params.spectralPanDepth;
    const spectralPanLfoRate = (spectralPanRate || 1) * (tempo / 60);

    // Reverb
    const reverbSendAmount = noteParams?.reverbSend !== undefined ? noteParams.reverbSend : 0;
    const currentReverbType = noteParams?.reverbType || refs.reverbTypeRef.current;
    const targetReverbNode = refs.reverbNodesRef.current[currentReverbType] || refs.reverbNodesRef.current['plate'];

    const baseShift = params.formantShift || 0;
    const currentShift = noteParams?.formantShift !== undefined ? (baseShift + noteParams.formantShift) : baseShift;
    const characterMorph = noteParams?.characterMorph !== undefined ? noteParams.characterMorph : (params.characterMorph ?? 0);
    const morphTarget = params.morphTarget || 'female';

    const normalizedShift = Math.max(-12, Math.min(12, currentShift)) / 12;
    let reverbEqCutoff = 6000 - (normalizedShift * 4000);
    reverbEqCutoff -= (characterMorph * 1000);
    reverbEqCutoff = Math.max(1000, Math.min(12000, reverbEqCutoff));

    const revLfoRate = noteParams?.reverbLfoRate !== undefined ? noteParams.reverbLfoRate : (params.reverbLfoRate || 0.1);
    const revLfoDepth = noteParams?.reverbLfoDepth !== undefined ? noteParams.reverbLfoDepth : (params.reverbLfoDepth || 0);

    // Delay
    const delaySendAmount = noteParams?.delaySend !== undefined ? noteParams.delaySend : (params.delaySend || 0);

    // Timbre Modulation
    let targetFormantShift = baseShift;
    if (noteParams?.formantShift !== undefined) {
      targetFormantShift = baseShift + noteParams.formantShift;
    } else if (noteParams?.timbre !== undefined) {
      targetFormantShift = baseShift + (noteParams.timbre * 12) - 6;
    }
    const startFormantShift = noteParams?.slideFromFormant !== undefined ? (baseShift + noteParams.slideFromFormant) : undefined;

    // General Params
    const pVibratoDepth = noteParams?.vibratoDepth;
    const pTremoloDepth = noteParams?.tremoloDepth !== undefined ? noteParams.tremoloDepth : params.tremoloDepth;
    const pTremoloRate = noteParams?.tremoloRate !== undefined ? noteParams.tremoloRate : params.tremoloRate;
    const pGateDepth = noteParams?.gateDepth !== undefined ? noteParams.gateDepth : params.gateDepth;
    const pGateRateHz = noteParams?.gateRate !== undefined
      ? (tempo / 60) * (noteParams.gateRate / 4)
      : (params.gateRate !== undefined ? (tempo / 60) * (params.gateRate / 4) : undefined);
    const pAttack = params.attack;
    const pDecay = params.decay;
    const pSustain = params.sustain;
    const pRelease = params.release;

    // Freeze
    const pFreeze = noteParams?.freeze !== undefined ? noteParams.freeze : params.freeze;
    const freezeRateSync = noteParams?.freezeLfoSync !== undefined ? noteParams.freezeLfoSync : params.freezeLfoSync;
    let pFreezeLfoRate: number | undefined;
    if (noteParams?.freezeLfoRate !== undefined) {
      pFreezeLfoRate = freezeRateSync ? getSyncedLfoHz(noteParams.freezeLfoRate, tempo) : noteParams.freezeLfoRate;
    } else if (params.freezeLfoRate !== undefined) {
      pFreezeLfoRate = freezeRateSync ? getSyncedLfoHz(params.freezeLfoRate, tempo) : params.freezeLfoRate;
    }
    const pFreezeLfoDepth = noteParams?.freezeLfoDepth !== undefined ? noteParams.freezeLfoDepth : params.freezeLfoDepth;
    const pGrainLfoRate = noteParams?.grainLfoRate !== undefined ? noteParams.grainLfoRate : params.grainLfoRate;
    const pGrainLfoDepth = noteParams?.grainLfoDepth !== undefined ? noteParams.grainLfoDepth : params.grainLfoDepth;
    const pGrainPosLfoDepth = noteParams?.grainPosLfoDepth !== undefined ? noteParams.grainPosLfoDepth : params.grainPosLfoDepth;
    const pTimeSmear = noteParams?.timeSmear !== undefined ? noteParams.timeSmear : params.timeSmear;

    // Envelopes
    const pFreezeEnvDepth = noteParams?.freezeEnvDepth !== undefined ? noteParams.freezeEnvDepth : params.freezeEnvDepth;
    const pTimeStretchEnvDepth = noteParams?.timeStretchEnvDepth !== undefined ? noteParams.timeStretchEnvDepth : params.timeStretchEnvDepth;
    const pGrainEnvDepth = noteParams?.grainEnvDepth !== undefined ? noteParams.grainEnvDepth : params.grainEnvDepth;
    const pGrainPitchEnvDepth = noteParams?.grainPitchEnvDepth !== undefined ? noteParams.grainPitchEnvDepth : params.grainPitchEnvDepth;
    const pGrainJitter = noteParams?.grainJitter !== undefined ? noteParams.grainJitter : params.grainJitter;
    const pGrainPitchQuantize = noteParams?.grainPitchQuantize !== undefined ? noteParams.grainPitchQuantize : params.grainPitchQuantize;

    // Effects
    const pGranularPitchShift = noteParams?.granularPitchShift !== undefined ? noteParams.granularPitchShift : params.granularPitchShift;
    const pBitcrush = noteParams?.bitcrush !== undefined ? noteParams.bitcrush : params.bitcrush;
    const pSpectralComp = noteParams?.spectralComp !== undefined ? noteParams.spectralComp : params.spectralComp;
    const pDownsample = noteParams?.downsample !== undefined ? noteParams.downsample : params.downsample;
    const pSubHarmonics = noteParams?.subHarmonics !== undefined ? noteParams.subHarmonics : params.subHarmonics;
    const pSpatialRouting = noteParams?.spatialRouting !== undefined ? noteParams.spatialRouting : (params.spatialRouting ?? 0);
    const pVocalChorus = noteParams?.vocalChorus !== undefined ? noteParams.vocalChorus : params.vocalChorus;
    const pVocoder = noteParams?.vocoder !== undefined ? noteParams.vocoder : params.vocoder;
    const pPhonemeDelayAmount = noteParams?.phonemeDelayAmount !== undefined ? noteParams.phonemeDelayAmount : params.phonemeDelayAmount;
    const pPhonemeDelayFeedback = noteParams?.phonemeDelayFeedback !== undefined ? noteParams.phonemeDelayFeedback : params.phonemeDelayFeedback;

    const pTransientExtraction = noteParams?.transientExtraction !== undefined ? noteParams.transientExtraction : params.transientExtraction;
    const pAutoTune = noteParams?.autoTune !== undefined ? noteParams.autoTune : params.autoTune;
    const pDrumDuckDepth = noteParams?.drumDuckDepth !== undefined ? noteParams.drumDuckDepth : params.drumDuckDepth;
    const pPhonemeFilterMod = noteParams?.phonemeFilterMod !== undefined ? noteParams.phonemeFilterMod : params.phonemeFilterMod;
    const pTranceGate = noteParams?.tranceGate;
    const pVolumeFilterMod = noteParams?.volumeFilterMod !== undefined ? noteParams.volumeFilterMod : params.volumeFilterMod;

    // Formant LFO
    const useFmtLfoSync = noteParams?.formantLfoSync ?? params.formantLfoSync ?? false;
    const rawFmtLfoRate = noteParams?.formantLfoRate !== undefined ? noteParams.formantLfoRate : params.formantLfoRate;
    const pFormantLfoRateHz = rawFmtLfoRate !== undefined ? (useFmtLfoSync ? ((tempo / 60) / (rawFmtLfoRate * 4)) : rawFmtLfoRate) : undefined;
    const pFormantLfoDepth = noteParams?.formantLfoDepth !== undefined ? noteParams.formantLfoDepth : params.formantLfoDepth;
    let pFormantLfoShape = noteParams?.customLfoShape !== undefined ? noteParams.customLfoShape : params.customLfoShape;
    if (pFormantLfoShape === undefined) {
      pFormantLfoShape = noteParams?.customLfoShape !== undefined ? noteParams.customLfoShape : params.customLfoShape;
    }
    const pCustomWindowShape = noteParams?.customWindowShape !== undefined ? noteParams.customWindowShape : params.customWindowShape;
    const pCustomGrainEnvelope = noteParams?.customGrainEnvelope !== undefined ? noteParams.customGrainEnvelope : params.customGrainEnvelope;

    // Formant Envelope
    const envSync = noteParams?.formantEnvSync ?? params.formantEnvSync ?? false;
    let pEnvAttack = noteParams?.formantEnvAttack ?? params.formantEnvAttack ?? 0;
    let pEnvDecay = noteParams?.formantEnvDecay ?? params.formantEnvDecay ?? 0;
    const pEnvAmount = noteParams?.formantEnvAmount ?? params.formantEnvAmount ?? 0;
    const pFormantEnvFollower = noteParams?.formantEnvFollower ?? params.formantEnvFollower ?? 0;
    if (envSync) {
      pEnvAttack = getSyncedSeconds(pEnvAttack as number, tempo);
      pEnvDecay = getSyncedSeconds(pEnvDecay as number, tempo);
    }

    const pPitchAttack = noteParams?.pitchAttack ?? params.pitchAttack ?? 0;
    const pPitchDecay = noteParams?.pitchDecay ?? params.pitchDecay ?? 0;
    const pPitchAmount = noteParams?.pitchAmount ?? params.pitchAmount ?? 0;

    const pFilterCutoff = noteParams?.filterCutoff !== undefined
      ? Math.max(20, noteParams.filterCutoff * 20000)
      : params.filterCutoff;
    const pFilterResonance = noteParams?.filterResonance !== undefined
      ? noteParams.filterResonance * 20
      : params.filterResonance;
    const pDriveAmount = noteParams?.drive !== undefined
      ? noteParams.drive
      : params.drive;
    // --- HOISTED PARAMETERS END ---


    // If Singing/Stretch Mode
    if (params.mode === 'stretch' && refs.singingVoiceManagerRef.current) {
      const manager = refs.singingVoiceManagerRef.current;
      const alignment = refs.vocalAlignmentsRef.current.get(params.sampleName);

      const triggerVoice = (noteStr: string, voice: SingingVoice, pitchOffset: number, overrideTime?: number, overrideDuration?: number, destination?: AudioNode, isNewBank: boolean = true, layer?: VowelLayerRole) => {
        const noteStrMidi = noteToMidi(noteStr);
        const noteStrHz = tunedNoteToFrequency(noteStr, tuning ?? null);
        // Not a note name: the voice stays silent (never MIDI 0).
        if (noteStrMidi === null || noteStrHz === null) return;
        const targetDuration = overrideDuration !== undefined ? overrideDuration : (durationSteps * stepTime);
        const originalDuration = buffer.duration;
        const triggerTime = overrideTime !== undefined ? overrideTime : actualTime;

        // Ensure voice connected to correct output (reuse FX strip — no per-trigger node leak)
        voice.disconnectOutput();
        releaseStretchFxRouting(voice);

        const mainDest = destination || refs.masterSaturationRef.current!;
        const driveAmount = noteParams?.drive !== undefined ? noteParams.drive : params.drive ?? 0;
        const stretchReverbNode =
          reverbSendAmount > 0 && targetReverbNode ? targetReverbNode : null;
        const stretchDelayNode =
          delaySendAmount > 0 && refs.delayNodeRef.current ? refs.delayNodeRef.current : null;

        const { strip, voiceEntry } = wireStretchFxRouting(
          voice,
          context,
          mainDest,
          stretchReverbNode,
          stretchDelayNode,
          driveAmount,
          makeDistortionCurve,
        );

        const filterCutoff =
          noteParams?.filterCutoff !== undefined
            ? Math.max(20, noteParams.filterCutoff * 20000)
            : (params.filterCutoff !== undefined ? Math.max(20, params.filterCutoff * 20000) : 20000);
        const filterResonance =
          noteParams?.filterResonance !== undefined
            ? noteParams.filterResonance * 20
            : (params.filterResonance ?? 0);
        strip.updateFilter(filterCutoff, filterResonance, triggerTime);
        // Bank volume: loop / wavetable apply it on their per-note GainNode; the
        // stretch voice has none, so it lands on the strip output.
        strip.updateVolume(params.volume ?? 1, triggerTime);

        const rawSpectralDepth =
          noteParams?.spectralPanDepth !== undefined ? noteParams.spectralPanDepth : spectralPanDepth;
        const spectralDepth =
          rawSpectralDepth !== undefined && rawSpectralDepth > 0
            ? rawSpectralDepth * performanceBudget.getSpectralPanMultiplier()
            : 0;
        // Disable VoiceFXStrip LFO pan if the worklet is handling grain-locked spectral panning
        const workletSpectralPan = pGrainPanSpreadOuter !== undefined && pGrainPanSpreadOuter > 0;
        if (!workletSpectralPan) {
          strip.updateSpectralPanning(spectralDepth, spectralPanLfoRate, triggerTime);
        } else {
          strip.updateSpectralPanning(0, 0, triggerTime); // Turn off strip LFO panning
        }

        strip.updateReverbSend(
          reverbSendAmount,
          revLfoRate,
          revLfoDepth,
          reverbEqCutoff,
          triggerTime,
        );
        strip.updateDelaySend(delaySendAmount, triggerTime);

        voice.connectOutput(layer ? connectVowelCrossfade(context, layer, triggerTime, voiceEntry) : voiceEntry);
        const vowel = layer?.role === "vowel" ? layer.plan : null;
        const rootMidi = vowel?.rootMidi ?? 60;

        // Apply Timbre Modulation (Formant Shift)
        const baseShift = params.formantShift || 0;
        let finalFormantShift: number | undefined;
        if (noteParams?.formantShift !== undefined) {
          finalFormantShift = baseShift + noteParams.formantShift;
        } else if (noteParams?.timbre !== undefined) {
          const mod = (noteParams.timbre * 12) - 6; // +/- 6 semitones
          finalFormantShift = baseShift + mod;
        } else if (params.formantShift !== undefined) {
          finalFormantShift = params.formantShift;
        }

        // Dynamic Formant Pitch Link: move formants with the played pitch by `ratio` semitones per semitone
        const formantLinkRatio = noteParams?.formantPitchLink ?? params.formantPitchLink ?? 0;
        if (formantLinkRatio !== 0) {
          const rootNote = params.rootNote ?? 60;
          const coarse = noteParams?.coarseTune ?? params.coarseTune ?? 0;
          const fine = (noteParams?.fineTune ?? params.fineTune ?? 0) / 100;
          const noteMidi = noteStrMidi + pitchOffsetSemitones + coarse + fine;
          finalFormantShift = (finalFormantShift ?? baseShift) + (noteMidi - rootNote) * formantLinkRatio;
        }

        if (finalFormantShift !== undefined) {
          voice.setFormantShift(finalFormantShift, triggerTime);
        }

        // Apply Character Morphing
        const morphAmount = noteParams?.characterMorph !== undefined ? noteParams.characterMorph : (params.characterMorph ?? 0);
        const morphTarget = params.morphTarget || 'female';
        voice.setCharacterMorph(morphAmount, morphTarget, 0.05); // Use short ramp time

        // Sync other params
        if (noteParams?.vibratoDepth !== undefined) {
          voice.setVibratoDepth(noteParams.vibratoDepth, triggerTime);
        } else if (params.vibratoDepth !== undefined) {
          voice.setVibratoDepth(params.vibratoDepth, triggerTime);
        }

        if (noteParams?.gateDepth !== undefined) {
          voice.setGateDepth(noteParams.gateDepth, triggerTime);
        } else if (params.gateDepth !== undefined) {
          voice.setGateDepth(params.gateDepth, triggerTime);
        }

        if (noteParams?.gateRate !== undefined) {
          const rateHz = (tempo / 60) * (noteParams.gateRate / 4);
          voice.setGateRate(rateHz, triggerTime);
        } else if (params.gateRate !== undefined) {
          const rateHz = (tempo / 60) * (params.gateRate / 4);
          voice.setGateRate(rateHz, triggerTime);
        }
        if (params.tremoloDepth !== undefined) voice.setTremoloDepth(params.tremoloDepth, triggerTime);
        if (params.tremoloRate !== undefined) voice.setTremoloRate(params.tremoloRate, triggerTime);

        if (noteParams?.gateDepth !== undefined) {
          voice.setGateDepth(noteParams.gateDepth, triggerTime);
        } else if (params.gateDepth !== undefined) {
          voice.setGateDepth(params.gateDepth, triggerTime);
        }

        if (noteParams?.gateRate !== undefined) {
          voice.setGateRate(noteParams.gateRate, triggerTime);
        } else if (params.gateRate !== undefined) {
          voice.setGateRate(params.gateRate, triggerTime);
        }

        if (noteParams?.breathIntensity !== undefined) {
          voice.setBreathIntensity(noteParams.breathIntensity, triggerTime);
        } else if (params.breathIntensity !== undefined) {
          voice.setBreathIntensity(params.breathIntensity, triggerTime);
        }
        if (params.attack !== undefined) voice.setAttack(params.attack, triggerTime);
        if (params.decay !== undefined) voice.setDecay(params.decay, triggerTime);
        if (params.sustain !== undefined) voice.setSustain(params.sustain, triggerTime);
        if (params.release !== undefined) voice.setRelease(params.release, triggerTime);

        // Apply per-step or global freeze
        if (noteParams?.freeze !== undefined) {
          voice.setFreeze(noteParams.freeze, triggerTime);
        } else if (params.freeze !== undefined) {
          voice.setFreeze(params.freeze, triggerTime);
        }

        // Apply Envelope Follower depths (global only)
        if (params.freezeEnvDepth !== undefined) voice.setFreezeEnvDepth(params.freezeEnvDepth, triggerTime);
        if (params.grainEnvDepth !== undefined) voice.setGrainEnvDepth(params.grainEnvDepth, triggerTime);
        if (noteParams?.grainPitchQuantize !== undefined) {
          voice.setGrainPitchQuantize(noteParams.grainPitchQuantize, triggerTime);
        } else if (params.grainPitchQuantize !== undefined) {
          voice.setGrainPitchQuantize(params.grainPitchQuantize, triggerTime);
        }

        if (noteParams?.tranceGate !== undefined) {
          voice.setTranceGate(noteParams.tranceGate, triggerTime);
        }

        // Apply Character Morphing
        voice.setCharacterMorph(characterMorph, morphTarget, 0.05); // Use short ramp time

        // Sync other params
        if (pVibratoDepth !== undefined) voice.setVibratoDepth(pVibratoDepth, triggerTime);
        if (pTremoloDepth !== undefined) voice.setTremoloDepth(pTremoloDepth * 100, triggerTime); // setTremoloDepth expects percentage 0-100
        if (pTremoloRate !== undefined) voice.setTremoloRate(pTremoloRate, triggerTime);
        if (pGateDepth !== undefined) voice.setGateDepth(pGateDepth, triggerTime);
        if (pGateRateHz !== undefined) voice.setGateRate(pGateRateHz, triggerTime);

        if (pAttack !== undefined) voice.setAttack(pAttack, triggerTime);
        if (pDecay !== undefined) voice.setDecay(pDecay, triggerTime);
        if (pSustain !== undefined) voice.setSustain(pSustain, triggerTime);
        if (pRelease !== undefined) voice.setRelease(pRelease, triggerTime);

        if (pFreeze !== undefined) voice.setFreeze(pFreeze, triggerTime);
        if (pFreezeLfoRate !== undefined) voice.setFreezeLfoRate(pFreezeLfoRate, triggerTime);
        if (pFreezeLfoDepth !== undefined) voice.setFreezeLfoDepth(pFreezeLfoDepth, triggerTime);
        if (pGrainLfoRate !== undefined) voice.setGrainLfoRate(pGrainLfoRate, triggerTime);
        if (pGrainLfoDepth !== undefined) voice.setGrainLfoDepth(pGrainLfoDepth, triggerTime);
        if (pGrainPosLfoDepth !== undefined) voice.setGrainPosLfoDepth(pGrainPosLfoDepth, triggerTime);
        if (pTimeSmear !== undefined) voice.setTimeSmear(pTimeSmear, triggerTime);

        if (pFreezeEnvDepth !== undefined) voice.setFreezeEnvDepth(pFreezeEnvDepth, triggerTime);
        if (pTimeStretchEnvDepth !== undefined) voice.setTimeStretchEnvDepth(pTimeStretchEnvDepth, triggerTime);
        if (pGrainEnvDepth !== undefined) voice.setGrainEnvDepth(pGrainEnvDepth, triggerTime);
        if (pGrainPitchEnvDepth !== undefined) voice.setGrainPitchEnvDepth(pGrainPitchEnvDepth, triggerTime);
        if (pGrainJitter !== undefined) voice.setGrainJitter(pGrainJitter, triggerTime);
        if (pGrainPitchQuantize !== undefined) voice.setGrainPitchQuantize(pGrainPitchQuantize, triggerTime);
        if (pGrainPanSpreadOuter !== undefined && voice.setGrainPanSpread) voice.setGrainPanSpread(pGrainPanSpreadOuter, triggerTime);

        if (pGranularPitchShift !== undefined) voice.setGranularPitchShift(pGranularPitchShift, triggerTime);
        if (pBitcrush !== undefined) voice.setBitcrush(pBitcrush, triggerTime);
        if (pSpectralComp !== undefined) voice.setSpectralComp(pSpectralComp, triggerTime);
        if (pDownsample !== undefined) voice.setDownsample(pDownsample, triggerTime);
        if (pSubHarmonics !== undefined && voice.setSubHarmonics) voice.setSubHarmonics(pSubHarmonics, triggerTime);
        if (pSpatialRouting !== undefined && voice.setSpatialRouting) voice.setSpatialRouting(pSpatialRouting, triggerTime);
        if (pVocalChorus !== undefined && voice.setVocalChorus) voice.setVocalChorus(pVocalChorus, triggerTime);
        if (pVocoder !== undefined && voice.setVocoder) voice.setVocoder(pVocoder, triggerTime);
        if (pPhonemeDelayAmount !== undefined && voice.setPhonemeDelayAmount) voice.setPhonemeDelayAmount(pPhonemeDelayAmount, triggerTime);
        if (pPhonemeDelayFeedback !== undefined && voice.setPhonemeDelayFeedback) voice.setPhonemeDelayFeedback(pPhonemeDelayFeedback, triggerTime);

        if (pTransientExtraction !== undefined && voice.setTransientExtraction) voice.setTransientExtraction(pTransientExtraction, triggerTime);
        if (pAutoTune !== undefined) voice.setAutoTune(pAutoTune, triggerTime);
        if (pDrumDuckDepth !== undefined && (voice as any).setDrumDuckDepth) (voice as any).setDrumDuckDepth(pDrumDuckDepth, triggerTime);
        if (pPhonemeFilterMod !== undefined) voice.setPhonemeFilterMod(pPhonemeFilterMod, triggerTime);
        if (pTranceGate !== undefined) voice.setTranceGate(pTranceGate, triggerTime);
        if (pVolumeFilterMod !== undefined && (voice as any).setVolumeFilterMod) (voice as any).setVolumeFilterMod(pVolumeFilterMod, triggerTime);
        if (pConsonantClarity !== undefined && ('setConsonantClarity' in voice)) (voice as unknown as { setConsonantClarity: (v: number, t: number) => void }).setConsonantClarity(pConsonantClarity, triggerTime);
        if (pConsonantSaturation !== undefined && ('setConsonantSaturation' in voice)) (voice as unknown as { setConsonantSaturation: (v: number, t: number) => void }).setConsonantSaturation(pConsonantSaturation, triggerTime);

        voice.setCustomWindowShape(pCustomWindowShape, triggerTime);
        voice.setCustomGrainEnvelope(pCustomGrainEnvelope);

        if (pFormantLfoRateHz !== undefined) voice.setFormantLfoRate(pFormantLfoRateHz, triggerTime);
        if (pFormantLfoDepth !== undefined) voice.setFormantLfoDepth(pFormantLfoDepth, triggerTime);
        voice.setFormantLfoShape(pFormantLfoShape);

        if (pEnvAmount !== 0) voice.setFormantEnvelope(pEnvAmount, pEnvAttack as number, pEnvDecay as number, triggerTime);
        voice.setFormantEnvFollower(pFormantEnvFollower as number, triggerTime);

        // Load buffer only if the voice doesn't already have it
        if (isNewBank) {
          voice.loadBuffer(vowel?.buffer ?? buffer.getChannelData(0));
        }

        // CHECK FOR SLICE TRIGGER MODE
        if (params.sliceMode === 'phoneme' && alignment && !vowel) {
          let sliceIndex = -1;
          let pitchRatio = 1.0;

          if (noteParams?.sliceIndex !== undefined) {
            sliceIndex = noteParams.sliceIndex;
            const targetMidi = noteStrMidi;
            const baseMidi = 60;
            pitchRatio = Math.pow(2, (targetMidi - baseMidi + pitchOffset + pitchOffsetSemitones) / 12);
          } else {
            sliceIndex = noteStrMidi - 60;
            pitchRatio = Math.pow(2, (pitchOffset + pitchOffsetSemitones) / 12);
          }

          if (sliceIndex >= 0) {
            const phonemeId = `${params.sampleName}_${sliceIndex}`;

            // Apply dynamic chops if enabled: vary reverse direction over time based on slice index
            const dynamicReverse = params.dynamicChops ? (sliceIndex % 2 === 1) : false;
            const finalReverse = noteParams?.reverse !== undefined ? noteParams.reverse : dynamicReverse;

            void voice.triggerSlice(
              buffer.getChannelData(0),
              sliceIndex,
              alignment,
              pitchRatio,
              finalReverse,
              targetDuration,
              triggerTime,
              phonemeId,
              noteParams?.velocity !== undefined ? noteParams.velocity : 1.0,
            );
            return;
          }
        }

        // 1. Calculate Time Ratio
        const timeRatio = vowel?.timeRatio ?? targetDuration / originalDuration;
        voice.setTimeRatio(timeRatio, triggerTime);

        // 2. Pitch Shift (with offset for harmonizer and slide support)
        const targetMidi = noteStrMidi + pitchOffsetSemitones;
        const targetHz = noteStrHz * Math.pow(2, (pitchOffset + pitchOffsetSemitones) / 12);

        if (noteParams?.slideFromMidi !== undefined) {
          const startMidi = noteParams.slideFromMidi + pitchOffsetSemitones;
          voice.setPitchFromMidi(startMidi + pitchOffset, rootMidi, triggerTime, undefined, undefined, tuning);
          // Glide over half the target duration or a minimum of 0.15s, bounded by actual duration
          const glideDuration = Math.min(Math.max(targetDuration * 0.5, 0.15), targetDuration);

          if (noteParams?.slideType === 'exponential' || params.portamentoType === 'exponential') {
            voice.exponentialRampPitchFromMidi(targetMidi + pitchOffset, rootMidi, triggerTime + glideDuration, undefined, undefined, tuning);
          } else {
            voice.linearRampPitchFromMidi(targetMidi + pitchOffset, rootMidi, triggerTime + glideDuration, undefined, undefined, tuning);
          }
        } else {
          voice.setPitchFromMidi(targetMidi + pitchOffset, rootMidi, triggerTime, undefined, undefined, tuning);
        }

        // 3. Phoneme Awareness: alignment + the step's painter edits
        // (pitch bend, volume, elasticity, …) from the Phoneme Painter
        // The vowel loop has no phonemes: drop the voice's last phrase timing.
        if (vowel) voice.clearPhonemeData();
        else if (alignment) {
          voice.setAlignment(alignment);
          voice.sendPhonemeDataToWorklet(targetDuration, noteParams?.phonemes);
        }

        // 4. Play

        // Pitch Envelope
        let finalPitchAmount = pPitchAmount;
        let finalPitchAttack = pPitchAttack;
        let finalPitchDecay = pPitchDecay;

        // Auto-pitch envelope on high velocity (e.g., > 0.85) if not manually overridden
        const velocity = noteParams?.velocity !== undefined ? noteParams.velocity : 1.0;
        if (velocity > 0.85 && finalPitchAmount === 0) {
            finalPitchAmount = 2.0; // 2 semitones
            finalPitchAttack = 0.01; // Fast attack
            finalPitchDecay = 0.08; // Fast decay
        }

        if (voice.setPitchAttack) {
          voice.setPitchAttack(finalPitchAttack, triggerTime);
        }
        if (voice.setPitchDecay) {
          voice.setPitchDecay(finalPitchDecay, triggerTime);
        }
        if (voice.setPitchAmount) {
          voice.setPitchAmount(finalPitchAmount, triggerTime);
        }

        voice.play(undefined, undefined, 1.0, noteParams?.reverse, targetHz);

        const releaseTime = triggerTime + targetDuration;
        // ⚡ Bolt Optimization: Replace main-thread setTimeout with worklet-scheduled noteOff
        voice.noteOff(releaseTime);
      };

      const runVoices = (noteStr: string, timeOffset: number, duration: number) => {
        const t = actualTime + timeOffset;

        const midi = noteToMidi(noteStr);
        const plan = planVowelLayer(vowelHybrid(), params, duration, midi === null ? null : midi + pitchOffsetSemitones, alignment);
        const mainVoiceData = manager.acquireVoiceForBank(params.sampleName);
        // Fade the TTS out only when the loop has a voice of its own.
        const vowelVoice = plan ? manager.acquireVoiceForBank(plan.bufferKey) : null;
        const layered = vowelVoice && vowelVoice.index !== mainVoiceData.index ? plan : null;
        triggerVoice(noteStr, mainVoiceData.voice, 0, t, duration, undefined, mainVoiceData.isNewBank, layered ? { plan: layered, role: "tts" } : undefined);
        if (layered) triggerVoice(noteStr, vowelVoice!.voice, 0, t, duration, undefined, vowelVoice!.isNewBank, { plan: layered, role: "vowel" });

        const effectiveChoir = noteParams?.choir !== undefined ? noteParams.choir : (params.choir || 0);

        if (effectiveChoir > 0 && pitchOffsetSemitones === 0) {
          const detune = 0.15;
          const gain = effectiveChoir * 0.7;

          if (refs.choirLeftGainRef.current) refs.choirLeftGainRef.current.gain.setTargetAtTime(gain, t, 0.02);
          if (refs.choirRightGainRef.current) refs.choirRightGainRef.current.gain.setTargetAtTime(gain, t, 0.02);

          const leftVoiceData = manager.acquireVoiceForBank(params.sampleName);
          if (leftVoiceData.index !== mainVoiceData.index) {
                        triggerVoice(noteStr, leftVoiceData.voice, detune, t, duration, refs.choirLeftGainRef.current!, leftVoiceData.isNewBank);
          }

          const rightVoiceData = manager.acquireVoiceForBank(params.sampleName);
          if (rightVoiceData.index !== mainVoiceData.index && rightVoiceData.index !== leftVoiceData.index) {
                        triggerVoice(noteStr, rightVoiceData.voice, -detune, t, duration, refs.choirRightGainRef.current!, rightVoiceData.isNewBank);
          }
        } else if (pitchOffsetSemitones === 0) {
          if (refs.choirLeftGainRef.current) refs.choirLeftGainRef.current.gain.setTargetAtTime(0, t, 0.02);
          if (refs.choirRightGainRef.current) refs.choirRightGainRef.current.gain.setTargetAtTime(0, t, 0.02);
        }
      };

      // For each note in the chord
      // ⚡ Bolt Optimization: Replacing forEach with for...of to prevent closure allocations on hot path
      for (const noteStr of notes) {
        if (shouldGlitch) {
          const numStutters = Math.floor(Math.random() * 3) + 2;
          const totalDur = durationSteps * stepTime;
          const stutterLen = Math.min(0.06, totalDur / numStutters);

          for (let i = 0; i < numStutters; i++) {
            runVoices(noteStr, i * stutterLen, stutterLen);
          }
          const played = numStutters * stutterLen;
          if (totalDur > played) {
            runVoices(noteStr, played, totalDur - played);
          }
        } else {
          for (let r = 0; r < retrigger; r++) {
            const offset = r * (subDurationSteps * stepTime);
            runVoices(noteStr, offset, subDurationSteps * stepTime);
          }
        }
      }
      return;
    }

    // Buffer playback mode (non-stretch)
    const playBufferSource = (startTime: number, duration: number, pitchSemitones: number) => {
      const source = context.createBufferSource();

      // Harmony voices arrive as an integer pitchOffsetSemitones plus detune folded into
      // fineTune. The pitchBank is Rubber Band output with formants preserved, so keying it on
      // the offset note keeps harmonies natural; the resample fallback (no bank, out of range,
      // still processing) chipmunks. formantShift has no stage in this chain.
      const targetMidi = pitchSemitones + pitchOffsetSemitones;
      const fineRatio = Math.pow(2, (noteParams?.fineTune ?? params.fineTune ?? 0) / 1200);
      let playbackBuffer: AudioBuffer;
      let pitchRatio = 1.0;

      if (multisampleBank?.pitchBank.has(targetMidi)) {
        playbackBuffer = multisampleBank.pitchBank.get(targetMidi)!;
        pitchRatio = params.playbackSpeed * fineRatio;
      } else {
        playbackBuffer = multisampleBank?.baseBuffer || buffer;
        const rootMidi = multisampleBank?.rootNote ?? 60;
        const speed = params.playbackSpeed;
        pitchRatio = speed * Math.pow(2, (targetMidi - rootMidi) / 12) * fineRatio;
      }

      if (noteParams?.reverse) {
        const clonedBuffer = context.createBuffer(
          playbackBuffer.numberOfChannels,
          playbackBuffer.length,
          playbackBuffer.sampleRate
        );
        for (let i = 0; i < playbackBuffer.numberOfChannels; i++) {
          const srcData = playbackBuffer.getChannelData(i);
          const destData = clonedBuffer.getChannelData(i);
          for (let j = 0; j < srcData.length; j++) {
            destData[j] = srcData[srcData.length - 1 - j];
          }
        }
        source.buffer = clonedBuffer;
      } else {
        source.buffer = playbackBuffer;
      }

      source.playbackRate.value = pitchRatio;

      const gain = context.createGain();
      gain.gain.value = params.volume;

      const filter = context.createBiquadFilter();
      filter.type = 'lowpass';
      const cutoff = noteParams?.filterCutoff !== undefined
        ? Math.max(20, noteParams.filterCutoff * 20000)
        : params.filterCutoff;
      filter.frequency.value = cutoff;

      const resonance = noteParams?.filterResonance !== undefined
        ? noteParams.filterResonance * 20
        : params.filterResonance;
      filter.Q.value = resonance;

      const shaper = context.createWaveShaper();
      const driveAmount = noteParams?.drive !== undefined ? noteParams.drive : params.drive;
      if (driveAmount > 0) {
        shaper.curve = makeDistortionCurve(driveAmount * 100);
      } else {
        shaper.curve = null;
      }

      let finalDestination: AudioNode = refs.masterSaturationRef.current!;
      if (params.pan !== undefined && params.pan !== 0) {
        const panner = context.createStereoPanner();
        panner.pan.value = params.pan;
        panner.connect(refs.masterSaturationRef.current!);
        finalDestination = panner;
      }

      source.connect(filter);
      filter.connect(shaper);
      shaper.connect(gain);
      gain.connect(finalDestination);

      source.start(startTime);
      if (duration > 0) {
        source.stop(startTime + duration);
      }
    };

    // ⚡ Bolt Optimization: Replacing forEach with for...of to prevent closure allocations on hot path
    for (const noteStr of notes) {
      const midi = noteToMidi(noteStr);
      if (midi === null) continue; // not a note name: never sounds

      if (shouldGlitch) {
        const numStutters = Math.floor(Math.random() * 3) + 2;
        const stutterLen = 0.06;

        for (let i = 0; i < numStutters; i++) {
          playBufferSource(actualTime + i * stutterLen, stutterLen, midi);
        }
        playBufferSource(actualTime + numStutters * stutterLen, 0, midi);
      } else {
        for (let r = 0; r < retrigger; r++) {
          const offset = r * (subDurationSteps * stepTime);
          playBufferSource(actualTime + offset, subDurationSteps * stepTime, midi);
        }
      }
    }
  };
}
