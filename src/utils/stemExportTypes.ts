/**
 * Option, input and report types of the stem export (moved out of
 * `stemExport.ts` for the module-size budget when the master ceiling guard
 * joined it).
 */
import type {
    Pattern,
    SynthParams,
    KickParams,
    SnareParams,
    HatParams,
    SamplerParams,
    Bass2Params,
    SongModulation,
    SongTempoMap,
    UnifiedAutomationLane,
} from '../types';
import type { TimeSignature } from './musicTheory';
import type { TrackKey } from '../constants/appDefaults';
import type { WavBitDepth } from './audioExport';
import type { LevelCurve } from '../audio/modulation/envelope';
import type { OfflineVocalBankReport } from '../audio/offline/vocalOfflineSupport';
import type { StemVocalInput } from './stemExportVocal';
import type { OfflineGraphReport } from '../audio/offline/compileOfflineGraph';
import type { SampleRatePref } from './audioContextPolicy';
import type { AudioTrackState } from '../arrangement/audioTracks';
import type { SongNoteFx } from '../sequencer/noteFx/types';
import type { OfflineAutomationReport } from '../audio/offline/offlineLaneAutomation';
import type { PcfSettings } from '../importers/rbs/types';
import type { MixBus, MixBusEngine } from '../audio/offline/mixBus/mixBus';
import type { LoudnessTargetKey } from '../audio/loudness';
import type { PatternRenderEngines } from './patternRenderer';
import type { MasterStemReport } from './stemMasterGuard';

/** Rates the export dialog offers explicitly; `native` goes through the pref. */
/**
 * Any positive rate. Not narrowed to 44100 | 48000: `native` resolves to
 * whatever the live context runs at (e.g. 96000 on a pro interface).
 */
export type StemExportSampleRate = number;

/**
 * How the master stem is built.
 *
 * - `live-patch` — the default. The dry sum bounced through the user's live
 *   patch bay via `compileOfflineGraph`, master FX and loudness stage included
 *   ("what you hear is what you bounce", #1233), then held to the export
 *   ceiling (−1 dBTP) whatever the live limiter was set to. If the bounce
 *   fails the master is the dry sum under the same ceiling, and the report
 *   says so (`routing: 'dry-exclusive-fallback'`).
 * - `dry-exclusive` — opt-in. The historical sample-sum of the dry stems: no
 *   master FX and no limiter, so a hot mix clips when it is encoded. What a
 *   stem pack for another DAW may want; never the default master.
 */
export type StemMasterChain = 'dry-exclusive' | 'live-patch';

export interface StemExportOptions {
    /** Explicit rate. When omitted, `sampleRatePref` + `liveSampleRate` decide. */
    sampleRate?: StemExportSampleRate;
    /**
     * User sample-rate policy (#1136). `native` resolves to `liveSampleRate`,
     * so an export matches the context the user is monitoring through.
     */
    sampleRatePref?: SampleRatePref;
    /**
     * `AudioContext.sampleRate` of the running engine. Defaults to the rate the
     * live context factory last recorded (`getLastLiveSampleRate`).
     */
    liveSampleRate?: number | null;
    /** Master stem routing. Defaults to `live-patch`. */
    masterChain?: StemMasterChain;
    /**
     * Asked once the stems are rendered and before anything is downloaded
     * (`exportStemsDownload` only). Return false to cancel. The UI uses it to
     * announce a dry fallback with the measured true peak.
     */
    beforeDownload?: (report: StemExportReport) => boolean | Promise<boolean>;
    /**
     * Called once with what the export actually did — the rate it ran at, the
     * master routing it ended up using, and the offline-graph report (including
     * WAM2 inserts that could not be rendered). The UI surfaces this instead of
     * leaving a degraded bounce to be discovered inside the ZIP.
     */
    onReport?: (report: StemExportReport) => void;
    /**
     * Take the finished master (after the ceiling) as samples. The WAV files
     * are then not encoded: `entries` holds `metadata.json` only. The video
     * export uses it for its sound track. `drySum` is what went into the
     * master chain, to tell how late the chain is.
     */
    onMaster?: (master: AudioBuffer, drySum: AudioBuffer) => void;
    bitDepth?: WavBitDepth;
    /** When true, uses song arrangement; otherwise exports the current pattern once. */
    useSongMode?: boolean;
    signal?: AbortSignal;
    onProgress?: (progress: number, label: string) => void;
    /**
     * Mix bus for the drum and master sums (#1341). Defaults to a fresh
     * `createMixBus()` — the C++ bus in a worker, or the JS path with a
     * reason — which the export disposes. An injected bus is the caller's to
     * dispose.
     */
    mixBus?: MixBus;
    /**
     * Loudness handling for the master stem.
     *
     * The report is always computed (and written into metadata.json); passing
     * `normalizeTo` additionally gain-matches the master stem to that target
     * and re-limits it so the ceiling still holds.
     *
     * `ceilingDbtp` is the true-peak ceiling a limited master is held to. When
     * omitted it is −1 dBTP, or the user's own lower ceiling.
     */
    loudness?: {
        normalizeTo?: number | LoudnessTargetKey;
        ceilingDbtp?: number;
        /** Oversampling for the offline true-peak measurement. Default 8×. */
        truePeakFactor?: number;
    };
}

export interface StemExportReport {
    sampleRate: number;
    sampleRatePref: SampleRatePref;
    bitDepth: WavBitDepth;
    /** `dry-exclusive`, `live-patch`, or `dry-exclusive-fallback`. */
    routing: string;
    routingNote: string;
    /** Null unless the master went through the offline patch-bay graph. */
    offlineGraph: OfflineGraphReport | null;
    /**
     * Sampler banks whose live sound the bank stems do not contain: HARM, a
     * note FX chain on a stretch bank, or a stretch bank the offline Rubber
     * Band host could not load (its stem is left out). Empty when none.
     */
    vocalOffline: OfflineVocalBankReport[];
    /** Which engine summed the stems, and why it fell back if it did. */
    mixBus: StemMixBusReport;
    /** Song automation lanes the stems play, and the routed ones they cannot (#1384). */
    automation: OfflineAutomationReport;
    /** What `master.wav` holds: channel count, ceiling, and the measured true peak. */
    master: MasterStemReport;
    /** One row per 303 part that had notes: the voice it rendered through, or why not. */
    voices303: Stem303PartReport[];
}

/**
 * How one 303 part (SYNTH A / SYNTH B with a `303-*` waveform, BASS 2) was
 * rendered: through the offline 303 engine of the voice it selected, or — with
 * the reason — through the generic per-hit synth the stems used before.
 */
export interface Stem303PartReport {
    track: 'partA' | 'partB' | 'bass2';
    /** The voice the part selected (`normalizeTB303Model`; what a freeze of it renders). */
    voice: string;
    route: '303-offline' | 'generic-synth';
    /** The engine that produced the stem: an offline 303 engine id, or `generic-synth`. */
    renderedBy: string;
    /**
     * The stem is not what the part plays live: the generic synth stood in, or
     * the voice's own engine was unavailable offline (openrb-338 module missing,
     * jc303 has no rosic engine offline).
     */
    degraded: boolean;
    /** Why `route` is `generic-synth`, what was substituted, and limits that still apply. */
    notes: string[];
}

export interface StemMixBusReport {
    /** Engine that produced the master stem's dry sum. */
    engine: MixBusEngine;
    /** Why the native worker was not used; null when it was. */
    reason: string | null;
    /** Per-channel sample peak of the dry sum, before any master bounce. */
    dryMasterPeaks: number[];
}

export interface StemExportParams {
    synthA: SynthParams;
    synthB: SynthParams;
    bass2: Bass2Params;
    kick: KickParams;
    snare: SnareParams;
    closedHat: HatParams;
    openHat: HatParams;
    sampler: SamplerParams;
}

/**
 * Snapshot of the runtime mute/solo mix, passed in rather than read from the
 * singleton inside the renderer so exports stay deterministic and testable.
 * Defaults to the live store.
 */
export type StemExportMuteSolo = (track: TrackKey) => boolean;

export interface StemExportInput {
    /** Per-track audibility. Defaults to the live mute/solo store. */
    isTrackAudible?: StemExportMuteSolo;
    songStructure: { [key in TrackKey]: number | null }[];
    /** Audio tracks and media of the song (#1629). Defaults to the live store. */
    audioTracks?: AudioTrackState;
    /** Linear arrangement (#1342). When present, song-mode export walks its clips. */
    arrangement?: import('../types').Arrangement;
    trackStorage: Record<TrackKey, (import('../types').PartSequence | import('../types').PartSequence[] | null)[]>;
    currentPattern: Pattern;
    tempo: number;
    /** Tempo and meter events (#1828). Song mode follows them; a pattern plays at `tempo`. */
    tempoMap?: SongTempoMap;
    /** The song's time signature (default 4/4), which the meter events change. */
    timeSignature?: TimeSignature;
    /** Song pattern length (default 32) — sets each measure's length. */
    stepCount?: number;
    /** Per-track loop lengths, tiled into each measure like live playback. */
    trackLengths?: import('./songMeter').TrackLengths;
    params: StemExportParams;
    engines?: PatternRenderEngines;
    sampleBuffers?: (AudioBuffer | null)[];
    /** Live HARM state: harmony layers exist only in the realtime graph. */
    harmonizerActive?: boolean;
    /** Alignments and vowel pack for stretch banks (offline Rubber Band host). */
    vocal?: StemVocalInput;
    /** Per-track note FX chains (#1345). Defaults to the live note FX store. */
    noteFx?: SongNoteFx;
    /**
     * Song automation lanes (#1384). Defaults to the live automation store's
     * lanes — none while automation playback is off, as live.
     */
    automationLanes?: readonly UnifiedAutomationLane[];
    /** The song's modulators, null for none. Defaults to the live store's. */
    modulation?: SongModulation | null;
    /** Set by `prepareSongParts`: the level each envelope follower reads, by source id. */
    followerLevels?: ReadonlyMap<string, LevelCurve>;
    /**
     * Pattern PCF for the live-patch master bounce. Defaults to the live master
     * PCF's state (an imported song's `pcfFilter`); `null` for none.
     */
    pcfSettings?: PcfSettings | null;
}

/** The files a stem export writes, before they are zipped. */
export interface StemFiles {
    /** `stems/<id>.wav` per stem, then `metadata.json`. */
    entries: { path: string; data: Uint8Array }[];
    report: StemExportReport;
}
