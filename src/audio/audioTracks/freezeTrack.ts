/**
 * Freeze a pattern track to an audio clip.
 *
 * The track renders the way its stem does (`songParts.ts`): the synth parts
 * through `freezeThroughPatch`, where a 303 part plays through the voice it
 * selected (`part303`), the drums and sampler banks through their stem
 * renderers, then the channel strip. Nothing of the master chain is printed:
 * the clip plays back through the live one.
 *
 * The audio goes to the media store and the song gets a clip of it on a free
 * audio track, as one edit. Undo takes the clip away and leaves the file,
 * which is content-addressed and may be in use elsewhere. The page keeps no
 * reference to the samples: the clip is paged from the store by
 * `AudioClipPlayer` like any imported one, and in a room the file stays on
 * this machine as an imported one does.
 */
import { addClip, isPatternClip } from '@/arrangement/model';
import { freeAudioTrackAt, registerMedia } from '@/arrangement/audioTracks';
import { storeAudio } from '@/audio/media/importAudioFile';
import type { MediaStore } from '@/audio/media/MediaStore';
import { peakCache } from '@/audio/media/peakCache';
import { liveProject } from '@/collab/liveProject';
import type { TrackKey } from '@/constants/appDefaults';
import { arrangementStore } from '@/stores/songRecordStore';
import { audioTrackStore } from '@/stores/audioTrackStore';
import { mixerStore } from '@/stores/mixerStore';
import { transportMixStore } from '@/stores/transportMixStore';
import type { Arrangement } from '@/types/song';
import { mixTargetOf } from '@/audio/mixer/mixParams';
import { describeOfflineVocalSupport, formatOfflineVocalWarning } from '@/audio/offline/vocalOfflineSupport';
import type { OfflineAutomationReport } from '@/audio/offline/offlineLaneAutomation';
import { resolveExportSampleRate } from '@/utils/audioContextPolicy';
import { keepAwakeWhile } from '@/utils/screenWakeLock';
import { swingPercentToClock } from '@/utils/musicTheory';
import { SONG_MODE_TRACKS } from '@/utils/songModeEditing';
import { prepareSongParts } from '@/utils/followerLevels';
import { isSynthPart, type SongParts } from '@/utils/songParts';
import { mergeRoutedAutomation, type Stem303Track } from '@/utils/stemExport303';
import type { Stem303PartReport, StemExportInput } from '@/utils/stemExportTypes';
import { freezeThroughPatch } from '@/utils/trackFreezer';
import { songStepFrame } from './renderOffline';

export interface FreezeTrackRequest {
    /** The song as the stem export takes it. */
    input: StemExportInput;
    track: TrackKey;
    /** Song mode on: the arrangement. Off: the current pattern, once. */
    songMode: boolean;
    /** The pattern slot the track plays when song mode is off. */
    slot: number;
}

export interface FrozenTrack {
    channels: Float32Array[];
    sampleRate: number;
    startStep: number;
    lengthSteps: number;
    /** What the clip does not have of the live part, in words. */
    notes: string[];
    voices303: Stem303PartReport[];
}

export interface FrozenClip {
    clipId: string;
    trackName: string;
    notes: string[];
}

const labelOf = (track: TrackKey) => SONG_MODE_TRACKS.find((t) => t.key === track)?.label ?? track;

/** The song step a frozen pattern goes on: where the arrangement first plays it from its first step, else 0. */
function placedStep({ input, track, slot }: Pick<FreezeTrackRequest, 'input' | 'track' | 'slot'>): number {
    return input.arrangement?.clips
        .find((c) => isPatternClip(c) && c.track === track && c.patternSlot === slot && !c.offsetSteps)?.startStep ?? 0;
}

/**
 * The timeline steps to keep, and where they go in the song. Song mode: the
 * loop / punch range when it is on, else the whole song. Pattern mode: the
 * pattern, on `placedStep`.
 */
function freezeSpan({ input, track, songMode, slot }: FreezeTrackRequest, totalSteps: number): { from: number; to: number; startStep: number } {
    const { clips = [], range } = input.arrangement ?? {};
    if (songMode && clips.length > 0) {
        const { startStep, endStep } = range && range.mode !== 'off' ? range : { startStep: 0, endStep: totalSteps };
        return { from: startStep, to: Math.min(endStep, totalSteps), startStep };
    }
    return { from: 0, to: totalSteps, startStep: placedStep({ input, track, slot }) };
}

function play({ context, input }: { context: BaseAudioContext; input: AudioNode }, buffer: AudioBuffer): void {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(input);
    source.start(0);
}

interface DryRender {
    buffer: AudioBuffer;
    voices303: Stem303PartReport[];
    automation: OfflineAutomationReport;
    vocal: string | null;
}

async function renderSynth(track: Stem303Track, parts: SongParts, tempo: number, sampleRate: number): Promise<DryRender> {
    const { generic, ...request } = parts.synthRequest(track);
    const { buffer, voices303, automation303 } = await freezeThroughPatch({
        durationSeconds: parts.timing.at(parts.timeline.totalSteps),
        sampleRate,
        masterChain: 'dry',
        schedule: async (compiled) => play(compiled, await generic()),
        part303: { ...request, tempo, timing: parts.mapSource && parts.timing, lanes: parts.automationLanes, laneTimeline: parts.laneTimeline },
    });
    return { buffer, voices303, automation: mergeRoutedAutomation(parts.automation.report, automation303), vocal: null };
}

async function renderSampler(parts: SongParts, input: StemExportInput): Promise<DryRender> {
    const { sequences } = parts.timeline;
    const unsupported = new Map<number, string>();
    const notRendered = [...parts.automation.report.notRendered];
    let sum: AudioBuffer | null = null;
    for (let bank = 0; bank < sequences.sampler.length; bank++) {
        if (!sequences.sampler[bank].steps.some(Boolean)) continue;
        const stem = await parts.renderSamplerBank(bank);
        if (stem.kind === 'unsupported') {
            unsupported.set(bank, stem.reason);
            continue;
        }
        notRendered.push(...(stem.notRendered ?? []));
        if (!sum) {
            sum = stem.buffer;
            continue;
        }
        for (let ch = 0; ch < sum.numberOfChannels; ch++) {
            const into = sum.getChannelData(ch);
            const from = stem.buffer.getChannelData(Math.min(ch, stem.buffer.numberOfChannels - 1));
            for (let i = 0; i < Math.min(into.length, from.length); i++) into[i] += from[i];
        }
    }
    if (!sum) throw new Error([...unsupported.values()][0] ?? 'no sampler bank could be rendered');
    const vocal = formatOfflineVocalWarning(describeOfflineVocalSupport({
        sampler: input.params.sampler,
        sequences: sequences.sampler,
        harmonizerActive: input.harmonizerActive,
        unsupported,
        noteFxBanks: new Set(input.params.sampler.flatMap((_, bank) => (parts.noteFxFor('sampler', bank) ? [bank] : []))),
    }));
    return { buffer: sum, voices303: [], automation: { ...parts.automation.report, notRendered }, vocal };
}

/** A 303 part that did not sound through its voice, with the reason the stem export reports. */
function voiceNotes(label: string, voices: readonly Stem303PartReport[]): string[] {
    return voices.filter((v) => v.degraded).map((v) =>
        `${label} (${v.voice}) ${v.route === 'generic-synth' ? 'used the generic synth' : `rendered as ${v.renderedBy}`}: ${v.notes.join('; ')}`);
}

/** Render `track` alone, dry but for its channel strip. Throws with a message a user can read. */
export async function renderFrozenTrack(request: FreezeTrackRequest): Promise<FrozenTrack> {
    const { track, songMode } = request;
    // The stems can take the Pyodide freezer for a generic part, which has one
    // set of params for the whole track; a freeze always renders note by note.
    const input: StemExportInput = { ...request.input, engines: { ...request.input.engines, pyodide: undefined } };
    const label = labelOf(track);
    const sampleRate = resolveExportSampleRate();
    const parts = await prepareSongParts(input, {
        sampleRate, useSongMode: songMode, liveMaster: false, placedAtStep: placedStep(request),
    });
    const { totalSteps, sequences } = parts.timeline;
    const { from, to, startStep } = freezeSpan({ ...request, input }, totalSteps);
    const played = track === 'sampler' ? sequences.sampler : [sequences[track]];
    if (!played.some((seq) => seq.steps.slice(from, Math.max(from, to)).some(Boolean))) {
        throw new Error(`${label} has no notes ${songMode ? 'in the song range' : 'in this pattern'}`);
    }

    const dry = isSynthPart(track)
        ? await renderSynth(track, parts, input.tempo, sampleRate)
        : track === 'sampler'
            ? await renderSampler(parts, input)
            : { buffer: await parts.renderDrum(track), voices303: [], automation: parts.automation.report, vocal: null };
    const buffer = await parts.mixer.apply(track, dry.buffer);

    // The frames the clip player puts these steps on, so the clip lines up with its stem to the sample.
    const clock = { tempo: input.tempo, swing: 0 };
    const frameOf = parts.mapSource
        ? (step: number) => Math.ceil(parts.timing.at(step) * sampleRate - 1e-6)
        : (step: number) => songStepFrame(step, clock, sampleRate);
    const [first, last] = [from, to].map((step) => Math.min(buffer.length, frameOf(step)));
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch).subarray(first, last));

    const notes = voiceNotes(label, dry.voices303);
    if (dry.vocal) notes.push(dry.vocal);
    const target = `${mixTargetOf(track)}.`;
    const lanes = parts.mixer.withLanes(dry.automation).notRendered.filter((skip) => skip.lane.startsWith(target));
    if (lanes.length) notes.push(`not in the audio: automation of ${[...new Set(lanes.map((skip) => skip.lane.slice(target.length)))].join(', ')}`);
    const strip = mixerStore.getSnapshot()[track];
    if (strip.reverbSend > 0 || strip.delaySend > 0) notes.push('its reverb and delay sends are not in the audio: set them on the audio track');
    if (swingPercentToClock(transportMixStore.getSnapshot().swing) > 0) notes.push('the audio is straight, without the swing');
    return { channels, sampleRate, startStep, lengthSteps: to - from, notes, voices303: dry.voices303 };
}

/** One edit: the media, the audio track if it is new, and the clip. */
function placeFrozen(name: string, frozen: Pick<FrozenTrack, 'startStep' | 'lengthSteps'>, media: Awaited<ReturnType<typeof storeAudio>>): { clipId: string; trackName: string } {
    const { startStep, lengthSteps } = frozen;
    const arrangement: Arrangement = arrangementStore.getSnapshot();
    const { state, id } = freeAudioTrackAt(audioTrackStore.getSnapshot(), arrangement, startStep, startStep + lengthSteps);
    if (!id) throw new Error('All 8 audio tracks have clips there: remove one to make room');
    const placed = addClip(arrangement, {
        kind: 'audio', track: id, mediaId: media.mediaId, startStep, lengthSteps, offsetFrames: 0, gainDb: 0, warp: 'off',
    });
    liveProject.beginGesture();
    liveProject.edit('human', () => {
        audioTrackStore.set(registerMedia(state, media.mediaId, media.ref));
        arrangementStore.set(placed.arrangement);
    }, `freeze ${name}`);
    return { clipId: placed.id, trackName: state.tracks.find((t) => t.id === id)?.name ?? id };
}

/** Render `track`, store the audio and put its clip on the timeline. */
export function freezeTrack(request: FreezeTrackRequest, store?: MediaStore): Promise<FrozenClip> {
    return keepAwakeWhile(() => freezeAndPlace(request, store));
}

async function freezeAndPlace(request: FreezeTrackRequest, store?: MediaStore): Promise<FrozenClip> {
    const name = labelOf(request.track);
    const { channels, sampleRate, notes, ...span } = await renderFrozenTrack(request);
    const media = await storeAudio(channels, sampleRate, `${name} (frozen)`, store);
    peakCache.prime(media.mediaId, media.peaks);
    return { ...placeFrozen(name, span, media), notes };
}
