import { useCallback, useMemo, useRef, useState } from 'react';

/** One sampler bank's voice, and where its edits go. */
export interface SamplerVoiceParams {
    rootNote?: number; // 0-96 (C1-C8)
    coarseTune?: number; // -24 to +24
    fineTune?: number; // -50 to +50
    formantShift?: number; // -12 to +12
    pitchAttack?: number; // 0-1
    pitchDecay?: number; // 0-1
    vibratoRate?: number; // Hz
    vibratoDepth?: number; // 0-1
    tremoloDepth?: number; // 0-1
    breathAmount?: number; // 0-1
    consonantClarity?: number; // 0-1
    consonantSaturation?: number; // 0-1
    vocoderMix?: number; // 0-1
    quality?: 'preview' | 'good' | 'better' | 'best';
    vocoderFormantShift?: number;
    vocoderPreservation?: number;
    vocoderAttack?: number;
    vocoderRelease?: number;
    stretchProfile?: 'vocal' | 'harmonic' | 'fast';
    stretchMode?: 'Time' | 'Pitch' | 'Formant';
    lockToSequencer?: boolean;
    onSamplerParamChange?: (param: string, value: number | string | boolean) => void;
}

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const midiToNote = (midi: number) => {
    const noteIndex = midi % 12;
    const octave = Math.floor(midi / 12) - 1; // MIDI 0 = C-1, we want C1 = MIDI 24
    return `${NOTES[noteIndex]}${octave}`;
};

/**
 * The voice panel's state: a local copy of every voice param (so a drag paints
 * without waiting for the store), the root-note ladder with its keyboard
 * navigation, and the harmonizer popover. `SamplerVoicePanel.tsx` renders it.
 */
export function useSamplerVoicePanel({
    rootNote = 60, // C4 default
    coarseTune = 0,
    fineTune = 0,
    formantShift = 0,
    pitchAttack = 0,
    pitchDecay = 0.5,
    vibratoRate = 5.5,
    vibratoDepth = 0,
    tremoloDepth = 0,
    breathAmount = 0,
    consonantClarity = 0,
    consonantSaturation = 0,
    vocoderMix = 0,
    vocoderFormantShift = 0,
    vocoderPreservation = 1.0,
    vocoderAttack = 0.01,
    vocoderRelease = 0.05,
    stretchProfile = 'vocal',
    stretchMode = 'Time',
    lockToSequencer = false,
    onSamplerParamChange,
}: SamplerVoiceParams) {
    const [localRootNote, setLocalRootNote] = useState(rootNote);
    const [localCoarse, setLocalCoarse] = useState(coarseTune);
    const [localFine, setLocalFine] = useState(fineTune);
    const [localFormant, setLocalFormant] = useState(formantShift);
    const [localPitchAtk, setLocalPitchAtk] = useState(pitchAttack);
    const [localPitchDec, setLocalPitchDecay] = useState(pitchDecay);
    const [localVibratoRate, setLocalVibratoRate] = useState(vibratoRate);
    const [localVibratoDepth, setLocalVibratoDepth] = useState(vibratoDepth);
    const [localTremoloDepth, setLocalTremoloDepth] = useState(tremoloDepth);
    const [localBreathAmount, setLocalBreathAmount] = useState(breathAmount);
    const [localConsonantClarity, setLocalConsonantClarity] = useState(consonantClarity);
    const [localConsonantSaturation, setLocalConsonantSaturation] = useState(consonantSaturation);
    const [localVocoderMix, setLocalVocoderMix] = useState(vocoderMix);
    const [localVocoderFormantShift, setLocalVocoderFormantShift] = useState(vocoderFormantShift);
    const [localVocoderPreservation, setLocalVocoderPreservation] = useState(vocoderPreservation);
    const [localVocoderAttack, setLocalVocoderAttack] = useState(vocoderAttack);
    const [localVocoderRelease, setLocalVocoderRelease] = useState(vocoderRelease);
    const [localQuality, setLocalQuality] = useState<typeof stretchProfile>(stretchProfile);
    const [localStretch, setLocalStretch] = useState<typeof stretchMode>(stretchMode);
    const [localLock, setLocalLock] = useState(lockToSequencer);
    const [isHarmonizerOpen, setIsHarmonizerOpen] = useState(false);

    const ladderButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
    const harmonizeTriggerRef = useRef<HTMLButtonElement>(null);

    const handleHarmonizerClose = useCallback(() => {
        setIsHarmonizerOpen(false);
        harmonizeTriggerRef.current?.focus();
    }, []);

    const handleRootNoteChange = (midi: number) => {
        setLocalRootNote(midi);
        onSamplerParamChange?.('rootNote', midi);
    };

    const handleParamChange = (param: string, value: number | string | boolean) => {
        switch (param) {
            case 'coarseTune': setLocalCoarse(value as number); break;
            case 'fineTune': setLocalFine(value as number); break;
            case 'formantShift': setLocalFormant(value as number); break;
            case 'pitchAttack': setLocalPitchAtk(value as number); break;
            case 'pitchDecay': setLocalPitchDecay(value as number); break;
            case 'vibratoRate': setLocalVibratoRate(value as number); break;
            case 'vibratoDepth': setLocalVibratoDepth(value as number); break;
            case 'tremoloDepth': setLocalTremoloDepth(value as number); break;
            case 'breathAmount': setLocalBreathAmount(value as number); break;
            case 'consonantClarity': setLocalConsonantClarity(value as number); break;
            case 'consonantSaturation': setLocalConsonantSaturation(value as number); break;
            case 'vocoderMix': setLocalVocoderMix(value as number); break;
            case 'vocoderFormantShift': setLocalVocoderFormantShift(value as number); break;
            case 'vocoderPreservation': setLocalVocoderPreservation(value as number); break;
            case 'vocoderAttack': setLocalVocoderAttack(value as number); break;
            case 'vocoderRelease': setLocalVocoderRelease(value as number); break;
            case 'stretchProfile': setLocalQuality(value as typeof stretchProfile); break;
            case 'stretchMode': setLocalStretch(value as typeof stretchMode); break;
            case 'lockToSequencer': setLocalLock(value as boolean); break;
        }
        onSamplerParamChange?.(param, value);
    };

    // Generate root note ladder (C1 = 24 to C8 = 108, showing range around current)
    const ladderNotes = useMemo(() => {
        const center = localRootNote;
        const start = Math.max(24, center - 6);
        const end = Math.min(108, center + 6);
        const notes = [];
        for (let i = start; i <= end; i++) {
            notes.push({ midi: i, note: midiToNote(i) });
        }
        return notes;
    }, [localRootNote]);

    const handleRootNoteKeyDown = (e: React.KeyboardEvent) => {
        let nextNote = localRootNote;
        let handled = false;

        if (e.key === 'ArrowUp') {
            nextNote = localRootNote + 1;
            handled = true;
        } else if (e.key === 'ArrowDown') {
            nextNote = localRootNote - 1;
            handled = true;
        } else if (e.key === 'PageUp') {
            nextNote = localRootNote + 12;
            handled = true;
        } else if (e.key === 'PageDown') {
            nextNote = localRootNote - 12;
            handled = true;
        }

        if (handled) {
            e.preventDefault();
            // Restrict to the visible range or absolute bounds if needed
            // Currently ladderNotes is computed relative to localRootNote
            // but we can clamp to 0-127 MIDI bounds
            const clamped = Math.max(0, Math.min(127, nextNote));
            if (clamped !== localRootNote) {
                handleRootNoteChange(clamped);
                // Focus the newly selected button on next render cycle
                setTimeout(() => {
                    const btn = ladderButtonRefs.current.get(clamped);
                    if (btn) btn.focus();
                }, 0);
            }
        }
    };

    return {
        localRootNote,
        localCoarse,
        localFine,
        localFormant,
        localPitchAtk,
        localPitchDec,
        localVibratoRate,
        localVibratoDepth,
        localTremoloDepth,
        localBreathAmount,
        localConsonantClarity,
        localConsonantSaturation,
        localVocoderMix,
        localVocoderFormantShift,
        localVocoderPreservation,
        localVocoderAttack,
        localVocoderRelease,
        localQuality,
        localStretch,
        localLock,
        ladderNotes,
        ladderButtonRefs,
        harmonizeTriggerRef,
        isHarmonizerOpen,
        setIsHarmonizerOpen,
        handleHarmonizerClose,
        handleRootNoteChange,
        handleRootNoteKeyDown,
        handleParamChange,
    };
}
