import { useCallback } from 'react'
import { NUM_STEPS } from '@/constants'
import { transportMixStore } from '@/stores/transportMixStore'
import { gridColumns } from '@/utils/songMeter'
import { midiToNote, noteToMidi } from '@/utils/musicTheory'
import type { Note, Pattern, PartSequence, PhonemeData } from '@/types'
import type { TrackKey } from '@/constants/appDefaults'
import type { PropertyChangeKey } from '@/components/note-selector/types'
import { updateSamplerStep, updateTrackStep, updateSamplerRange, updateTrackRange } from './patternUpdates'
import { pasteSteps } from '@/utils/clipboardUtils'
import { dropRests, isRestTrack, toggleDrawnRest } from '@/utils/restSteps'

/** The note a step clicked on gets on a non-sampler track. */
const defaultNoteFor = (rowKey: Exclude<keyof Pattern, 'sampler'>): string => (rowKey === 'partB' ? 'C3' : 'C4');

type TrackStorage = Record<TrackKey, (PartSequence | PartSequence[] | null)[]>;
/** Minimal event shape handleStepToggle needs — real pointer events and test mocks both satisfy it. */
interface StepToggleEvent {
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    preventDefault: () => void;
}

export function usePatternHandlers(deps: {
    patternRef: React.MutableRefObject<Pattern>;
    setPattern: React.Dispatch<React.SetStateAction<Pattern>>;
    activeSamplerBankRef: React.MutableRefObject<number>;
    contextMenu: { x: number; y: number; track: TrackKey; step: number } | null;
    setContextMenu: React.Dispatch<React.SetStateAction<{ x: number; y: number; track: TrackKey; step: number } | null>>;
    setSelection: React.Dispatch<React.SetStateAction<{ trackKey: TrackKey; startStep: number; endStep: number; } | null>>;
    trackStorageRef: React.MutableRefObject<TrackStorage>;
    activeTrackSlotsRef: React.MutableRefObject<Record<TrackKey, number>>;
    setTrackStorage: React.Dispatch<React.SetStateAction<TrackStorage>>;
    setActiveTrackSlots: React.Dispatch<React.SetStateAction<Record<TrackKey, number>>>;
    setSelectedTrack: React.Dispatch<React.SetStateAction<TrackKey>>;
    onTrackSlotRecall?: (track: TrackKey, slotIndex: number) => void;
}) {
    const {
        patternRef, setPattern, activeSamplerBankRef,
        contextMenu, setContextMenu, setSelection,
        trackStorageRef, activeTrackSlotsRef, setTrackStorage, setActiveTrackSlots,
        setSelectedTrack, onTrackSlotRecall,
    } = deps;

    const updateStorageForTrackInner = useCallback((track: TrackKey, sequence: PartSequence | PartSequence[]) => {
        setTrackStorage(prev => {
            const copy = { ...prev };
            copy[track] = [...copy[track]];
            copy[track][activeTrackSlotsRef.current[track]] = sequence;
            return copy;
        });
    }, [setTrackStorage, activeTrackSlotsRef]);

    const handlePatternChange = useCallback((rowKey: keyof Pattern, i: number, _subIndex?: number | unknown, updates?: { length?: number, slide?: boolean, chord?: string[], sliceIndex?: number }) => {
        const prev = patternRef.current;
        const copy = { ...prev };
        let changedSequence;
        if (rowKey === 'sampler') {
            const bankIndex = activeSamplerBankRef.current;
            const newSampler = [...prev.sampler];
            newSampler[bankIndex] = { ...newSampler[bankIndex], steps: [...newSampler[bankIndex].steps] };
            const steps = newSampler[bankIndex].steps;
            const existing = steps[i];
            if (updates) {
                if (existing) {
                    const newStep = { ...existing };
                    if (updates.length !== undefined) newStep.length = updates.length;
                    if (updates.slide !== undefined) newStep.slide = updates.slide;
                    if (updates.chord !== undefined) newStep.chord = updates.chord;
                    if (updates.sliceIndex !== undefined) newStep.sliceIndex = updates.sliceIndex;
                    steps[i] = newStep;
                    if (updates.length !== undefined) { for (let k = 1; k < updates.length; k++) { const nextStepIdx = i + k; if (nextStepIdx < steps.length) { steps[nextStepIdx] = null; } } }
                }
            } else { if (existing) { steps[i] = null; } else { steps[i] = { note: 'C4', velocity: 1, length: 1, slide: false }; } }
            copy.sampler = newSampler;
            changedSequence = newSampler;
        } else {
            copy[rowKey] = { ...prev[rowKey], steps: [...prev[rowKey].steps] };
            const steps = copy[rowKey].steps;
            const existing = steps[i];
            if (updates) {
                if (existing) {
                    const newStep = { ...existing };
                    if (updates.length !== undefined) newStep.length = updates.length;
                    if (updates.slide !== undefined) newStep.slide = updates.slide;
                    if (updates.chord !== undefined) newStep.chord = updates.chord;
                    steps[i] = newStep;
                    if (updates.length !== undefined) { for (let k = 1; k < updates.length; k++) { const nextStepIdx = i + k; if (nextStepIdx < steps.length) { steps[nextStepIdx] = null; } } }
                }
            } else { if (existing) { steps[i] = null; } else { steps[i] = { note: defaultNoteFor(rowKey), velocity: 1, length: 1, slide: false }; } }
            // An edited step is the user's now: its imported rest goes (and the steps a new length covers).
            copy[rowKey] = dropRests(copy[rowKey], i, i + Math.max(1, updates?.length ?? 1) - 1);
            changedSequence = copy[rowKey];
        }
        setPattern(copy);
        updateStorageForTrackInner(rowKey as TrackKey, changedSequence);
    }, [updateStorageForTrackInner, patternRef, activeSamplerBankRef, setPattern]);

    const handleStepToggle = useCallback((rowKey: TrackKey, index: number, e: StepToggleEvent) => {
        if (e.altKey && isRestTrack(rowKey) && !patternRef.current[rowKey].steps[index]) {
            // Alt on an empty 303 step draws a ReBirth rest there, or takes it off (divergence 2).
            e.preventDefault();
            const prev = patternRef.current;
            const seq = toggleDrawnRest(prev[rowKey], index, defaultNoteFor(rowKey));
            if (seq === prev[rowKey]) return;
            setPattern({ ...prev, [rowKey]: seq });
            updateStorageForTrackInner(rowKey, seq);
            return;
        }
        if (e.altKey) { e.preventDefault(); let step = null; if (rowKey === 'sampler') { step = patternRef.current.sampler[activeSamplerBankRef.current].steps[index]; } else { step = patternRef.current[rowKey].steps[index]; } if (step) { handlePatternChange(rowKey, index, undefined, { slide: !step.slide }); } return; }
        if (e.ctrlKey || e.metaKey) { e.preventDefault(); let step = null; if (rowKey === 'sampler') { step = patternRef.current.sampler[activeSamplerBankRef.current].steps[index]; } else { step = patternRef.current[rowKey].steps[index]; } if (step) { if (step.chord && step.chord.length > 0) { handlePatternChange(rowKey, index, undefined, { chord: [] }); } else { const root = noteToMidi(step.note); if (root !== null) { const chord = [midiToNote(root + 4), midiToNote(root + 7)]; handlePatternChange(rowKey, index, undefined, { chord }); } } } return; }
        const pattern = patternRef.current;
        let step = null;
        if (rowKey === 'sampler') { step = pattern.sampler[activeSamplerBankRef.current].steps[index]; }
        else { step = pattern[rowKey].steps[index]; }
        const isActive = !!step;
        if (isActive) {
            setSelection({ trackKey: rowKey, startStep: index, endStep: index });
            return;
        }
        handlePatternChange(rowKey, index, e);
    }, [handlePatternChange, patternRef, activeSamplerBankRef, setSelection, setPattern, updateStorageForTrackInner]);

    const handlePitchChange = useCallback((trackKey: TrackKey, step: number, pitch: number) => {
        if (trackKey !== 'sampler') return;
        const note = midiToNote(pitch);
        setPattern(prev => {
            const bankIdx = activeSamplerBankRef.current;
            const updater = (stepData: Note | null) => stepData ? { ...stepData, note } : { note, velocity: 1, length: 1 };
            const newPattern = updateSamplerStep(prev, bankIdx, step, updater);
            updateStorageForTrackInner('sampler', newPattern.sampler);
            return newPattern;
        });
    }, [updateStorageForTrackInner, activeSamplerBankRef, setPattern]);

    const handlePhonemeUpdate = useCallback((
        trackKey: TrackKey,
        bankIndex: number,
        step: number,
        phonemes: PhonemeData[] | undefined
    ) => {
        if (trackKey !== 'sampler') return;
        setPattern(prev => {
            const newPattern = { ...prev };
            const newSampler = [...newPattern.sampler];
            const newBank = { ...newSampler[bankIndex] };
            newBank.steps = [...newBank.steps];
            if (newBank.steps[step]) {
                newBank.steps[step] = { ...newBank.steps[step], phonemes };
            } else {
                newBank.steps[step] = { note: 'C4', velocity: 1, length: 1, phonemes };
            }
            newSampler[bankIndex] = newBank;
            newPattern.sampler = newSampler;
            updateStorageForTrackInner('sampler', newSampler);
            return newPattern;
        });
    }, [updateStorageForTrackInner, setPattern]);

    const handleNoteSelect = useCallback((note: string) => {
        if (!contextMenu) return;

        const trackKey = contextMenu.track;
        const stepIndex = contextMenu.step;

        setPattern(prev => {
            const updater = (stepData: Note | null) => stepData ? { ...stepData, note } : { note, velocity: 1, length: 1 };

            let newPattern;
            let changedSequence;

            if (trackKey === 'sampler') {
                const bankIdx = activeSamplerBankRef.current;
                newPattern = updateSamplerStep(prev, bankIdx, stepIndex, updater);
                changedSequence = newPattern.sampler;
            } else {
                newPattern = updateTrackStep(prev, trackKey, stepIndex, updater);
                changedSequence = newPattern[trackKey];
            }

            updateStorageForTrackInner(trackKey, changedSequence);
            return newPattern;
        });

        setContextMenu(null);
    }, [contextMenu, updateStorageForTrackInner, activeSamplerBankRef, setPattern, setContextMenu]);

    const handleNoteLengthChange = useCallback((newLength: number) => {
        if (!contextMenu) return;

        const prev = patternRef.current;
        const trackKey = contextMenu.track;
        const stepIndex = contextMenu.step;

        let newPattern = prev;

        if (trackKey === 'sampler') {
            const bankIdx = activeSamplerBankRef.current;
            newPattern = updateSamplerStep(newPattern, bankIdx, stepIndex, (stepData) => stepData ? { ...stepData, length: newLength } : stepData);
            if (newLength > 1) {
                newPattern = updateSamplerRange(newPattern, bankIdx, stepIndex + 1, Math.min(stepIndex + newLength - 1, 255), () => null);
            }
            updateStorageForTrackInner(trackKey, newPattern.sampler);
        } else {
            newPattern = updateTrackStep(newPattern, trackKey, stepIndex, (stepData) => stepData ? { ...stepData, length: newLength } : stepData);
            if (newLength > 1) {
                newPattern = updateTrackRange(newPattern, trackKey, stepIndex + 1, Math.min(stepIndex + newLength - 1, 255), () => null);
            }
            updateStorageForTrackInner(trackKey, newPattern[trackKey]);
        }

        setPattern(newPattern);
        setContextMenu(null);
    }, [contextMenu, updateStorageForTrackInner, patternRef, activeSamplerBankRef, setPattern, setContextMenu]);

    const handleNotePropertyChange = useCallback((
        key: PropertyChangeKey,
        value: number | boolean | string | number[]
    ) => {
        if (!contextMenu) return;

        const trackKey = contextMenu.track;
        const stepIndex = contextMenu.step;
        const prev = patternRef.current;

        const updater = (stepData: Note | null) => {
            if (!stepData) return stepData;
            const newStep: Note = { ...stepData };
            // `key` spans fields of several different value types; the typeof
            // guards above already prove `value` matches `key`'s field type.
            const writable = newStep as unknown as Record<string, number | boolean | string | number[]>;

            if (key === 'reverse' ||
                key === 'formantEnvSync' ||
                key === 'formantLfoSync' ||
                key === 'freezeLfoSync') {
                if (typeof value === 'boolean') writable[key] = value;
            }
            else if (key === 'reverbType') {
                if (typeof value === 'string') writable[key] = value;
            }
            else {
                if (typeof value === 'number') writable[key] = value;
            }

            return newStep;
        };

        let newPattern;
        let changedSequence;
        if (trackKey === 'sampler') {
            const bankIdx = activeSamplerBankRef.current;
            newPattern = updateSamplerStep(prev, bankIdx, stepIndex, updater);
            changedSequence = newPattern.sampler;
        } else {
            newPattern = updateTrackStep(prev, trackKey, stepIndex, updater);
            changedSequence = newPattern[trackKey];
        }

        updateStorageForTrackInner(trackKey, changedSequence);
        setPattern(newPattern);
    }, [contextMenu, updateStorageForTrackInner, patternRef, activeSamplerBankRef, setPattern]);

    const handleClearPattern = useCallback(() => {
        if (window.confirm("Clear current pattern?")) {
            const n = Math.max(NUM_STEPS, gridColumns(transportMixStore.meterRef.current));
            const emptySteps = () => Array<Note | null>(n).fill(null);
            const emptyPattern: Pattern = {
                partA: { steps: emptySteps() },
                partB: { steps: emptySteps() },
                bass2: { steps: emptySteps() },
                kick: { steps: emptySteps() },
                snare: { steps: emptySteps() },
                closedHat: { steps: emptySteps() },
                openHat: { steps: emptySteps() },
                sampler: Array.from({ length: 8 }, () => ({ steps: emptySteps() })),
            };
            setPattern(emptyPattern);
            setTrackStorage(prevStorage => {
                const storageCopy = { ...prevStorage };
                const keys = Object.keys(storageCopy) as TrackKey[];
                for (let i = 0; i < keys.length; i++) {
                    const key = keys[i];
                    storageCopy[key] = [...storageCopy[key]];
                    storageCopy[key][activeTrackSlotsRef.current[key]] = emptyPattern[key];
                }
                return storageCopy;
            });
        }
    }, [setPattern, setTrackStorage, activeTrackSlotsRef]);

    const handleTrackSlotClick = useCallback((track: TrackKey, slotIndex: number) => {
        const currentTrackPattern = track === 'sampler' ? patternRef.current.sampler : patternRef.current[track];
        const storedPattern = trackStorageRef.current[track][slotIndex];
        if (storedPattern) {
            setPattern(prev => ({ ...prev, [track]: storedPattern }));
            setActiveTrackSlots(prev => ({ ...prev, [track]: slotIndex }));
        } else {
            setTrackStorage(prev => {
                const copy = { ...prev };
                copy[track] = [...prev[track]];
                copy[track][slotIndex] = currentTrackPattern;
                return copy;
            });
            setActiveTrackSlots(prev => ({ ...prev, [track]: slotIndex }));
        }
        onTrackSlotRecall?.(track, slotIndex);
    }, [patternRef, trackStorageRef, setPattern, setTrackStorage, setActiveTrackSlots, onTrackSlotRecall]);

    const handleSelectRow = useCallback((k: TrackKey) => setSelectedTrack(k), [setSelectedTrack]);

    /** Several tracks / banks as one undoable edit ("Freeze FX" on all sampler banks). */
    const handleReplaceManyTrackSteps = useCallback((edits: ReadonlyArray<{ trackKey: TrackKey; bankIndex: number; steps: (Note | null)[] }>) => {
        if (edits.length === 0) return;
        const prev = patternRef.current;
        let next: Pattern = prev;
        const touched = new Set<TrackKey>();
        for (const { trackKey, bankIndex, steps } of edits) {
            if (trackKey === 'sampler') {
                const newSampler = [...next.sampler];
                newSampler[bankIndex] = { ...newSampler[bankIndex], steps };
                next = { ...next, sampler: newSampler };
            } else {
                next = { ...next, [trackKey]: { ...next[trackKey], steps } };
            }
            touched.add(trackKey);
        }
        // Two roll edits can land inside one React commit (a drag release and
        // a key press); the second must build on the first.
        patternRef.current = next;
        setPattern(next);
        for (const trackKey of touched) {
            updateStorageForTrackInner(trackKey, trackKey === 'sampler' ? next.sampler : next[trackKey]);
        }
    }, [patternRef, setPattern, updateStorageForTrackInner]);

    /**
     * Replace one track's steps as a single undoable edit (piano roll, #1345).
     * The roll computes `steps` with the pure edits in
     * `components/piano-roll/model/rollEdits.ts`; this is the only place they
     * reach the pattern, so undo/redo and track storage see them like any grid
     * edit. `bankIndex` picks the sampler bank and is ignored for synth tracks.
     */
    const handleReplaceTrackSteps = useCallback((trackKey: TrackKey, bankIndex: number, steps: (Note | null)[]) => {
        handleReplaceManyTrackSteps([{ trackKey, bankIndex, steps }]);
    }, [handleReplaceManyTrackSteps]);

    /** Paste a clipboard payload at `targetStep` with the grid's own paste rules. */
    const handlePasteTrackSteps = useCallback((trackKey: TrackKey, bankIndex: number, clip: (Note | null)[], targetStep: number) => {
        const prev = patternRef.current;
        const next = pasteSteps(prev, clip, trackKey, targetStep, bankIndex);
        if (next === prev) return;
        patternRef.current = next;
        setPattern(next);
        updateStorageForTrackInner(trackKey, trackKey === 'sampler' ? next.sampler : next[trackKey]);
    }, [patternRef, setPattern, updateStorageForTrackInner]);

    const handleEditLength = useCallback((k: TrackKey, i: number, len: number) => {
        handlePatternChange(k, i, undefined, { length: len });
    }, [handlePatternChange]);

    return {
        updateStorageForTrack: updateStorageForTrackInner,
        handlePatternChange,
        handleStepToggle,
        handlePitchChange,
        handlePhonemeUpdate,
        handleNoteSelect,
        handleNoteLengthChange,
        handleNotePropertyChange,
        handleClearPattern,
        handleTrackSlotClick,
        handleSelectRow,
        handleEditLength,
        handleReplaceTrackSteps,
        handleReplaceManyTrackSteps,
        handlePasteTrackSteps,
    };
}
