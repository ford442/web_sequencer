import type {
    Arrangement, AudioEngine, Bass2Params, HatParams, KickParams, PartSequence, Pattern,
    ResolvedTrakEvent, SamplerBankParams, SamplerParams, SnareParams, SynthParams,
} from '../../types';
import type { MainSequencerHandle } from '../../components/MainSequencer';
import type { TrackKey } from '../../constants/appDefaults';
import type { ScaleDefinition } from '../../utils/musicTheory';
import type { AutomationScheduler } from '../../audio/automation/AutomationScheduler';

export interface UseStepHandlerOptions {
    audioEngine: AudioEngine | null;
    tempo: number;
    onParamChange: ((bankIdx: number, key: keyof SamplerBankParams, value: number, rampTime?: number) => void) | undefined;
    currentStepRef: React.MutableRefObject<number>;
    sequencerRef: React.RefObject<MainSequencerHandle | null>;
    patternRef: React.MutableRefObject<Pattern>;
    lastFreqRef: React.MutableRefObject<Record<string, number>>;
    lastSamplerMidiRef: React.MutableRefObject<Record<number, number>>;
    lastSamplerFormantRef: React.MutableRefObject<Record<number, number>>;
    synthARef: React.MutableRefObject<SynthParams>;
    synthBRef: React.MutableRefObject<SynthParams>;
    bass2Ref: React.MutableRefObject<Bass2Params>;
    kickRef: React.MutableRefObject<KickParams>;
    snareRef: React.MutableRefObject<SnareParams>;
    closedHatRef: React.MutableRefObject<HatParams>;
    openHatRef: React.MutableRefObject<HatParams>;
    currentScaleRef: React.MutableRefObject<ScaleDefinition | null>;
    samplerRef: React.MutableRefObject<SamplerParams>;
    samplerVoiceParamsRef: React.MutableRefObject<{
        drive: number;
        rootNote: number;
        coarseTune: number;
        fineTune: number;
        formantShift: number;
        attack: number;
        decay: number;
        stretchProfile: 'vocal' | 'harmonic' | 'fast';
        stretchMode: 'Time' | 'Pitch' | 'Formant';
        lockToSequencer: boolean;
        pan?: number;
    }>;
    activeSamplerBankRef: React.MutableRefObject<number>;
    sliceHighlightRef: React.MutableRefObject<((slice: number) => void) | null>;
    isSongModeActiveRef: React.MutableRefObject<boolean>;
    /** Linear arrangement (#1342) — the song the linear player reads. */
    arrangementRef: React.MutableRefObject<Arrangement>;
    songMeasureRef: React.MutableRefObject<number>;
    isFirstStepRef: React.MutableRefObject<boolean>;
    trackStorageRef: React.MutableRefObject<Record<TrackKey, (PartSequence | PartSequence[] | null)[]>>;
    setCurrentSongMeasure: (measure: number) => void;
    /** Optional automation scheduler for AudioParam-scheduled 303/synth automation. */
    automationSchedulerRef?: React.MutableRefObject<AutomationScheduler | null>;
    /** Resolved TRAK events from an imported RBS song for sub-step automation scheduling. */
    trakEventsRef?: React.MutableRefObject<ResolvedTrakEvent[] | null>;
    rbsArrangementExtrasRef?: React.MutableRefObject<import('../appState/useSongModeState').RbsArrangementExtras | null>;
    setSynthA?: React.Dispatch<React.SetStateAction<SynthParams>>;
    setSynthB?: React.Dispatch<React.SetStateAction<SynthParams>>;
    setBass2?: React.Dispatch<React.SetStateAction<Bass2Params>>;
    sessionEngineRef?: React.MutableRefObject<import('../../session/SessionLaunchEngine').SessionLaunchEngine | null>;
    sessionClockRef?: React.MutableRefObject<{ step: number; audioTime: number; tempo: number }>;
    setIsSongModeActive?: (active: boolean) => void;
    onSessionTick?: (playing: Record<TrackKey, number | null>) => void;
}
