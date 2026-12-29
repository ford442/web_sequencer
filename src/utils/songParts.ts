/**
 * The parts of a song, set up for a dry offline render: the timeline, the note
 * FX, the automation lanes and the mixer strips, and one renderer per track.
 *
 * The stem export and the track freeze (`audio/audioTracks/freezeTrack.ts`)
 * both render through this, so a frozen track is the stem of that track.
 */
import { NUM_STEPS } from '../constants';
import type { TrackKey } from '../constants/appDefaults';
import { mapTimingSource, stepTimingOf, uniformStepTiming, type MapTimingSource, type StepTiming } from '../arrangement/stepTiming';
import { createTempoMap } from '../arrangement/tempoMap';
import { songStepClock, type StepClock } from '../audio/audioTracks/clipTiming';
import type { SongModulation, SynthParams, UnifiedAutomationLane } from '../types';
import { OfflineMixer } from '../audio/mixer/renderStrip';
import type { LaneTimeline } from '../audio/automation/laneResolver';
import { withModulation } from '../audio/modulation/offline';
import { resolveSynthLaneAutomation } from '../audio/offline/offlineLaneAutomation';
import { getMasterPcf } from '../audio/pcf/masterPcf';
import { measurePassStarts } from '../sequencer/noteFx/chain';
import { noteFxLaneLookup } from '../sequencer/noteFx/runtime';
import { chainIsActive, type NoteFxTrack } from '../sequencer/noteFx/types';
import { automationStore } from '../stores/automationStore';
import { mixerStore } from '../stores/mixerStore';
import { modulationStore } from '../stores/modulationStore';
import { noteFxStore } from '../stores/noteFxStore';
import { transportMixStore } from '../stores/transportMixStore';
import { bass2ToSynthParams, renderDrumPattern, renderSynthPattern, type PatternNoteFx } from './patternRenderer';
import { DEFAULT_TIME_SIGNATURE } from './musicTheory';
import { trackLoopLength, transportGrid } from './songMeter';
import { resolveSongTimeline, timelineDurationSeconds, type ResolvedTimeline } from './songTimeline';
import type { Stem303Request, Stem303Track } from './stemExport303';
import type { StemExportInput } from './stemExportTypes';
import { renderSamplerBankStem, type SamplerBankStem } from './stemExportVocal';

export type DrumTrack = 'kick' | 'snare' | 'closedHat' | 'openHat';

/** The automation-lane target of each synth part. */
export const SYNTH_LANE_TARGETS = { partA: 'synthA', partB: 'synthB', bass2: 'bass2' } as const satisfies Record<Stem303Track, string>;

export interface SongPartsOptions {
    sampleRate: number;
    /** The arrangement; otherwise the current pattern, once. */
    useSongMode: boolean;
    /** The render bounces through the live master chain: the sends return there, and its PCF lanes play. */
    liveMaster: boolean;
    /** Pattern mode, or a song without clips: the song step the pattern will sit on, whose tempo it takes (#1828). Absent: the song's base tempo. */
    placedAtStep?: number;
    signal?: AbortSignal;
}

export interface SongParts {
    timeline: ResolvedTimeline;
    /** Frames of the whole timeline. */
    targetLength: number;
    /** Seconds of the whole timeline. */
    seconds: number;
    /** Where the timeline's steps are: the tempo map's times, or `tempo`'s when it never changes (#1828). */
    timing: StepTiming;
    /** What `timing` is made from when the tempo changes; undefined when it does not. */
    mapSource: MapTimingSource | undefined;
    /** The straight song clock the audio clips are placed on. */
    clock: StepClock;
    automationLanes: readonly UnifiedAutomationLane[];
    laneTimeline: LaneTimeline;
    /** Each track goes through its strip (`mixer.apply`) after it is rendered (#1796). */
    mixer: OfflineMixer;
    /** The song's lanes as the synth parts play them, and what they cannot play. */
    automation: ReturnType<typeof resolveSynthLaneAutomation>;
    noteFxFor: (track: NoteFxTrack, salt?: number) => PatternNoteFx | undefined;
    /** What `createStem303Renderer` renders for a synth part; `generic` is its non-303 path. */
    synthRequest: (track: Stem303Track) => Stem303Request;
    renderDrum: (track: DrumTrack) => Promise<AudioBuffer>;
    renderSamplerBank: (bankIndex: number) => Promise<SamplerBankStem>;
}

/** The modulators a render of `input` plays: its own, else the live song's. */
export function modulationOf(input: Pick<StemExportInput, 'modulation'>): SongModulation | null {
    return input.modulation === undefined ? modulationStore.getSnapshot() : input.modulation;
}

/** A song with envelope followers needs their levels first: `prepareSongParts` (followerLevels.ts). */
export function createSongParts(input: StemExportInput, options: SongPartsOptions): SongParts {
    const { sampleRate, useSongMode, liveMaster, signal } = options;
    const { params, tempo } = input;
    const stepCount = input.stepCount ?? NUM_STEPS;
    const timeline = resolveSongTimeline(
        input.songStructure,
        input.trackStorage,
        input.currentPattern,
        useSongMode,
        { stepCount: input.stepCount, trackLengths: input.trackLengths },
        input.arrangement,
    );
    // The map runs along the song: a pattern on its own has the base tempo.
    const fromStep = useSongMode && input.arrangement?.clips.length !== 0 ? 0 : options.placedAtStep;
    const mapSource = fromStep === undefined ? undefined : mapTimingSource(tempo, input.tempoMap, fromStep);
    const mapped = mapSource && stepTimingOf(mapSource);
    const seconds = mapped ? mapped.at(timeline.totalSteps) : timelineDurationSeconds(timeline.totalSteps, tempo);
    const timing = mapped ?? uniformStepTiming(seconds / Math.max(1, timeline.totalSteps), tempo);
    const renderOpts = { tempo, timing: mapped, sampleRate, signal, engines: input.engines };

    // Note FX (#1345): the same chain the live step handler plays, one pass
    // per track loop — re-anchored at each measure in song mode, as live.
    const songNoteFx = input.noteFx ?? noteFxStore.exportChains();
    const noteFxFor: SongParts['noteFxFor'] = (track, salt = 0) => {
        const chain = songNoteFx[track];
        if (!chainIsActive(chain)) return undefined;
        const loopLength = trackLoopLength({ stepCount, trackLengths: input.trackLengths ?? {} }, track);
        return {
            chain,
            loopLength,
            passStarts: useSongMode ? measurePassStarts(timeline.measureStepCounts, loopLength) : undefined,
            salt,
            lookup: noteFxLaneLookup(track),
        };
    };

    // Automation lanes (#1384): resolved onto the timeline exactly as the live
    // scheduler plays them, measure by measure — clip lanes (#1494) layered
    // over the song lanes on the steps their clips cover.
    const automationLanes = input.automationLanes
        ?? (automationStore.getState().playbackEnabled ? automationStore.exportLanes() : []);
    const { sequences } = timeline;
    const laneTimeline: LaneTimeline = withModulation({
        totalSteps: timeline.totalSteps,
        stepCount,
        songMode: useSongMode,
        arrangement: useSongMode ? input.arrangement : undefined,
    }, {
        modulation: modulationOf(input),
        timing,
        stepsPerBar: transportGrid({ stepCount, timeSignature: input.timeSignature ?? DEFAULT_TIME_SIGNATURE }).stepsPerBar,
        noteOn: (track, step) => (track === 'sampler'
            ? sequences.sampler.some((bank) => !!bank.steps[step])
            : !!sequences[track].steps[step]),
        patch: (target) => params[target],
        mixer: mixerStore.getSnapshot(),
        pcf: input.pcfSettings === undefined ? getMasterPcf()?.settings ?? null : input.pcfSettings,
        levels: input.followerLevels,
    });
    const mixer = new OfflineMixer({
        mixer: mixerStore.getSnapshot(),
        lanes: automationLanes,
        timeline: laneTimeline,
        timing,
        sampleRate,
        reverbType: transportMixStore.getSnapshot().reverbType,
        sends: liveMaster,
    });
    const automation = resolveSynthLaneAutomation(
        automationLanes,
        laneTimeline,
        [
            { target: 'synthA', waveform: params.synthA.waveform ?? '', patch: params.synthA, sequence: timeline.sequences.partA },
            { target: 'synthB', waveform: params.synthB.waveform ?? '', patch: params.synthB, sequence: timeline.sequences.partB },
            { target: 'bass2', waveform: params.bass2.waveform ?? '', patch: params.bass2, sequence: timeline.sequences.bass2 },
        ],
        { masterPcf: liveMaster },
    );

    const synthRequest: SongParts['synthRequest'] = (track) => {
        const target = SYNTH_LANE_TARGETS[track];
        const sequence = timeline.sequences[track];
        const noteFx = noteFxFor(track);
        const genericParams = (): SynthParams => (target === 'bass2' ? bass2ToSynthParams(params.bass2) : params[target]);
        return {
            track,
            params: params[target],
            sequence,
            noteFxActive: noteFx !== undefined,
            generic: () => renderSynthPattern(genericParams(), { ...renderOpts, sequence, noteFx, automation: automation.byTarget[target] }),
        };
    };

    return {
        timeline,
        targetLength: Math.ceil(seconds * sampleRate),
        seconds,
        timing,
        mapSource,
        clock: songStepClock(tempo, 0, mapSource && createTempoMap(mapSource)),
        automationLanes,
        laneTimeline,
        mixer,
        automation,
        noteFxFor,
        synthRequest,
        renderDrum: (track) => renderDrumPattern(track, params[track], { ...renderOpts, sequence: timeline.sequences[track] }),
        renderSamplerBank: (bankIndex) => renderSamplerBankStem({
            bankIndex,
            sequence: timeline.sequences.sampler[bankIndex],
            sampleBuffer: input.sampleBuffers?.[bankIndex] ?? null,
            params: params.sampler[bankIndex],
            tempo,
            timing: mapped,
            sampleRate,
            signal,
            noteFx: noteFxFor('sampler', bankIndex),
            vocal: input.vocal,
        }),
    };
}

/** Tracks `createStem303Renderer` takes: the synth parts. */
export function isSynthPart(track: TrackKey): track is Stem303Track {
    return track in SYNTH_LANE_TARGETS;
}
