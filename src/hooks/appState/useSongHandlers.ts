import { useCallback } from 'react'
import type { Arrangement, AudioEngine, Pattern, PartSequence, SynthParams, Bass2Params, KickParams, SnareParams, HatParams, SamplerParams } from '../../types'
import type { TrackKey } from '../../constants/appDefaults'
import type { AlignmentResult } from '../../engines/rubberband/PhonemeAligner'
import type { PyodideLike } from '../../utils/pyodideBuffers'
import { hasActiveModulation } from '../../audio/modulation/model'
import { modulationStore } from '../../stores/modulationStore'
import { tempoMapStore } from '../../stores/tempoMapStore'
import { transportMixStore } from '../../stores/transportMixStore'
import { keepAwakeWhile } from '../../utils/screenWakeLock'

export function useSongHandlers(deps: {
    songStructure: ({ [key in TrackKey]: number | null })[];
    setSongStructure: React.Dispatch<React.SetStateAction<({ [key in TrackKey]: number | null })[]>>;
    setIsSongModeOpen: React.Dispatch<React.SetStateAction<boolean>>;
    patternRef: React.MutableRefObject<Pattern>;
    songStructureRef: React.MutableRefObject<({ [key in TrackKey]: number | null })[]>;
    /** Linear arrangement (#1342): XM export walks its timeline (#1494). */
    arrangementRef: React.MutableRefObject<Arrangement>;
    trackStorageRef: React.MutableRefObject<Record<TrackKey, (PartSequence | PartSequence[] | null)[]>>;
    tempoRef: React.MutableRefObject<number>;
    synthARef: React.MutableRefObject<SynthParams>;
    synthBRef: React.MutableRefObject<SynthParams>;
    bass2Ref: React.MutableRefObject<Bass2Params>;
    kickRef: React.MutableRefObject<KickParams>;
    snareRef: React.MutableRefObject<SnareParams>;
    closedHatRef: React.MutableRefObject<HatParams>;
    openHatRef: React.MutableRefObject<HatParams>;
    samplerRef: React.MutableRefObject<SamplerParams>;
    audioEngine: AudioEngine | null;
    pyodide: PyodideLike | null;
    sampleBuffers: (AudioBuffer | null)[];
    showToast: (message: string, type?: 'success' | 'error' | 'info') => void;
}) {
    const {
        songStructure, setSongStructure, setIsSongModeOpen,
        patternRef, songStructureRef, arrangementRef, trackStorageRef, tempoRef,
        synthARef, synthBRef, bass2Ref, kickRef, snareRef, closedHatRef, openHatRef, samplerRef,
        audioEngine, pyodide, sampleBuffers, showToast,
    } = deps;

    const handleSongModeToggle = useCallback(() => setIsSongModeOpen(prev => !prev), [setIsSongModeOpen]);

    const handleSongStructureUpdate = useCallback((idx: number, key: TrackKey, val: number | null) => {
        setSongStructure(prev => {
            const copy = [...prev];
            copy[idx] = { ...copy[idx], [key]: val };
            return copy;
        });
    }, [setSongStructure]);

    const handleAddMeasure = useCallback(() => {
        setSongStructure(prev => [...prev, {
            partA: null, partB: null, bass2: null, kick: null, snare: null,
            closedHat: null, openHat: null, sampler: null,
        }]);
    }, [setSongStructure]);

    const handleRemoveMeasure = useCallback(() => {
        const currentStructure = songStructure;
        if (currentStructure.length === 0) return;
        const last = currentStructure[currentStructure.length - 1];
        const hasData = Object.values(last).some(v => v !== null);
        if (hasData) {
            if (!window.confirm("The last measure contains patterns. Are you sure you want to remove it?")) return;
        }
        setSongStructure(prev => prev.slice(0, -1));
    }, [songStructure, setSongStructure]);

    /** Build the `.xm` "Export XM" downloads (also the agent render hook's `exportXm`). */
    const buildXmExport = useCallback(async () => {
        // Dynamically imported so the XM writer (xm_save_lib) never lands in the
        // entry chunk — only an actual "Export XM" click does.
        const { buildSongXM } = await import('../../utils/xmExport');
        // Renders every instrument offline: the screen must not lock on it.
        return keepAwakeWhile(() => buildSongXM(
            songStructureRef.current,
            trackStorageRef.current,
            {
                synthA: synthARef.current,
                synthB: synthBRef.current,
                bass2: bass2Ref.current,
                kick: kickRef.current,
                snare: snareRef.current,
                closedHat: closedHatRef.current,
                openHat: openHatRef.current,
                sampler: samplerRef.current,
            },
            tempoRef.current,
            patternRef.current,
            { webGpuEngine: audioEngine?.webGpuEngine, wasmEngine: audioEngine?.wasmEngine, pyodide },
            sampleBuffers,
            {
                stepCount: transportMixStore.meterRef.current.stepCount,
                trackLengths: transportMixStore.meterRef.current.trackLengths,
                arrangement: arrangementRef.current,
            },
        ));
    }, [audioEngine, pyodide, sampleBuffers, songStructureRef, arrangementRef, trackStorageRef, tempoRef, patternRef, synthARef, synthBRef, bass2Ref, kickRef, snareRef, closedHatRef, openHatRef, samplerRef]);

    const handleExportXM = useCallback(() => {
        void Promise.all([buildXmExport(), import('../../utils/xmExport')]).then(([result, { downloadXM }]) => {
            downloadXM(result.bytes);
            // The .xm still downloaded; surface anything the format could not hold.
            if (result.truncationMessage) showToast(result.truncationMessage, 'error');
            else if (tempoMapStore.ref.current?.tempo.length) showToast(`XM export plays at ${tempoRef.current} BPM throughout: tempo changes are not in the file`, 'error');
            else if (hasActiveModulation(modulationStore.getSnapshot())) showToast('Modulators are not in the .xm file: the knobs they move stand still', 'error');
        }).catch((e: unknown) => {
            console.error('XM export failed:', e);
            showToast('XM export failed', 'error');
        });
    }, [buildXmExport, showToast, tempoRef]);

    return {
        handleSongModeToggle,
        handleSongStructureUpdate,
        handleAddMeasure,
        handleRemoveMeasure,
        handleExportXM,
        buildXmExport,
    };
}

/** Where `handleLoadSample` puts a buffer, when not the active bank. */
export interface LoadSampleOptions {
    /** Bank to load into; defaults to the active bank. */
    bankIndex?: number;
    /** Skip the prior-less phoneme alignment run after loading. */
    skipVocalPrep?: boolean;
}

export function useSampleHandlers(deps: {
    audioEngine: AudioEngine | null;
    activeSamplerBank: number;
    ttsPhrases: string[];
    setSampleBuffers: React.Dispatch<React.SetStateAction<(AudioBuffer | null)[]>>;
    setSampler: React.Dispatch<React.SetStateAction<SamplerParams>>;
    setActiveAlignment: React.Dispatch<React.SetStateAction<AlignmentResult | null>>;
}) {
    const { audioEngine, activeSamplerBank, ttsPhrases, setSampleBuffers, setSampler, setActiveAlignment } = deps;

    const handleLoadSample = useCallback(async (
        name: string,
        buffer: AudioBuffer,
        onProgress?: (progress: number) => void,
        opts: LoadSampleOptions = {},
    ) => {
        if (!audioEngine) return;
        const bank = opts.bankIndex ?? activeSamplerBank;
        await audioEngine.loadSampleToEngine(name, buffer, onProgress);
        setSampleBuffers(prev => {
            const next = [...prev];
            next[bank] = buffer;
            return next;
        });
        const bankName = `bank_${bank}`;
        setSampler(prev => {
            const newParams = [...prev];
            newParams[bank] = { ...newParams[bank], sampleName: bankName };
            return newParams;
        });
        // A caller that aligns the vocal itself (with duration priors) skips
        // this prior-less pass, which could otherwise land after its own.
        if (audioEngine.prepareVocal && !opts.skipVocalPrep) {
            const text = ttsPhrases[bank] || "Hello World";
            void audioEngine.prepareVocal(bank, text).then(() => {
                if (audioEngine.getAlignment && bank === activeSamplerBank) {
                    setActiveAlignment(audioEngine.getAlignment(bank));
                }
            });
        }
    }, [audioEngine, activeSamplerBank, ttsPhrases, setSampleBuffers, setSampler, setActiveAlignment]);

    return { handleLoadSample };
}
