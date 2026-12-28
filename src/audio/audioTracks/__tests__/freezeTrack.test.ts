/**
 * Freezing a pattern track to an audio clip (freezeTrack.ts): a 303 part's clip
 * is its stem and plays where the pattern plays, every other part renders
 * through its stem's renderer, and the clip lands on the song as one undo step.
 *
 * The offline graph is a recording stand-in, as in trackFreezer.voice303.test.ts;
 * the 303 engines, the media store and the audio-track render are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NUM_STEPS } from '@/constants';
import type { Arrangement, AudioClip, Note, PartSequence, PatternClip, SynthParams } from '@/types';
import type { CompiledOfflineGraph } from '@/audio/offline/compileOfflineGraph';
import type { FreezeThroughPatchOptions } from '@/utils/trackFreezer';

type RenderFn = (...args: unknown[]) => Promise<AudioBuffer>;
const renderers = vi.hoisted(() => ({
    synth: vi.fn<RenderFn>(), drum: vi.fn<RenderFn>(), bank: vi.fn<(options: { bankIndex: number }) => Promise<unknown>>(),
}));
vi.mock('@/utils/patternRenderer', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/utils/patternRenderer')>(),
    renderSynthPattern: renderers.synth,
    renderDrumPattern: renderers.drum,
}));
vi.mock('@/utils/stemExportVocal', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/utils/stemExportVocal')>(),
    renderSamplerBankStem: renderers.bank,
}));
vi.mock('@/audio/OfflineRenderer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/audio/OfflineRenderer')>();
    // On this thread: the render workers have no place in a unit test.
    return { ...actual, render303FreezeOffline: ((voice, pattern, options) => actual.render303FreezeOffline(voice, pattern, { ...options, sync: true })) as typeof actual.render303FreezeOffline };
});

const graph = vi.hoisted(() => ({ options: [] as unknown[] }));
vi.mock('@/audio/offline/compileOfflineGraph', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/audio/offline/compileOfflineGraph')>(),
    renderThroughOfflineGraph: async (options: { sampleRate: number; schedule: (compiled: CompiledOfflineGraph) => void | Promise<void> }) => {
        graph.options.push(options);
        const sources: Array<{ buffer: AudioBuffer | null }> = [];
        const context = {
            sampleRate: options.sampleRate,
            createBufferSource: () => {
                const source = { buffer: null, connect: () => undefined, start: () => undefined };
                sources.push(source);
                return source;
            },
        };
        await options.schedule({ context, input: {} } as unknown as CompiledOfflineGraph);
        return { buffer: sources[0].buffer, report: { rendered: true } };
    },
}));
const freezeCalls = vi.hoisted(() => vi.fn<(options: unknown) => void>());
vi.mock('@/utils/trackFreezer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/trackFreezer')>();
    return {
        ...actual,
        freezeSynthTrack: () => { throw new Error('a freeze never takes the Pyodide freezer'); },
        freezeThroughPatch: (options: FreezeThroughPatchOptions) => { freezeCalls(options); return actual.freezeThroughPatch(options); },
    };
});

import { createArrangement, placeClip } from '@/arrangement/model';
import { EMPTY_AUDIO_TRACK_STATE, addAudioTrack, freeAudioTrackAt, type AudioTrackState } from '@/arrangement/audioTracks';
import { MediaStore } from '@/audio/media/MediaStore';
import type { ProjectFileBackend } from '@/services/projectFileBackends';
import { liveProject } from '@/collab/liveProject';
import { startLiveProject, stopLiveProject } from '@/collab/liveProjectRuntime';
import { arrangementStore } from '@/stores/songRecordStore';
import { audioTrackStore } from '@/stores/audioTrackStore';
import { mixerStore } from '@/stores/mixerStore';
import { transportMixStore } from '@/stores/transportMixStore';
import type { StemExportInput } from '@/utils/stemExportTypes';
import { createStem303Renderer } from '@/utils/stemExport303';
import { createSongParts } from '@/utils/songParts';
import { freezeTrack, renderFrozenTrack, type FreezeTrackRequest } from '../freezeTrack';
import { renderAudioTracksOffline, songStepFrame } from '../renderOffline';

/** A step is not a whole number of frames at this tempo. */
const TEMPO = 133;
const STEPS = 16;

function bufferOf(channels: number, length: number, sampleRate: number, fill = 0): AudioBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length).fill(fill));
    return {
        length, sampleRate, numberOfChannels: channels, duration: length / sampleRate,
        getChannelData: (c: number) => data[c],
    } as unknown as AudioBuffer;
}

function memoryStore(): { store: MediaStore; files: Map<string, Uint8Array> } {
    const files = new Map<string, Uint8Array>();
    const backend: ProjectFileBackend = {
        kind: 'memory',
        writeFile: (path, data) => { files.set(path, typeof data === 'string' ? new TextEncoder().encode(data) : data.slice()); return Promise.resolve(); },
        readFile: (path) => Promise.resolve(files.get(path) ?? null),
        readText: () => Promise.resolve(null),
        exists: (path) => Promise.resolve(files.has(path)),
        deleteFile: (path) => { files.delete(path); return Promise.resolve(); },
        listDirs: () => Promise.resolve([]),
        deleteDir: () => Promise.resolve(),
    };
    return { store: new MediaStore(backend), files };
}

const EMPTY: PartSequence = { steps: Array.from({ length: NUM_STEPS }, () => null) };
const note = (name: string, over: Partial<Note> = {}): Note => ({ note: name, velocity: 0.9, ...over });
function line(over: (index: number) => Partial<Note> = () => ({})): PartSequence {
    const names = ['C2', 'C2', 'D#2', 'G2'];
    return { steps: Array.from({ length: NUM_STEPS }, (_, i) => (i % 4 === 3 ? null : note(names[i % 4], over(i)))) };
}
const synth = (over: Partial<SynthParams> = {}): SynthParams => ({
    waveform: 'sawtooth', pitch: 0, filterCutoff: 2800, filterResonance: 8, attack: 0.01, decay: 0.4, sustain: 0.5,
    release: 0.1, length: 0.25, volume: 0.9, delayTime: 0, delayFeedback: 0, delayMix: 0, ...over,
} as SynthParams);

const placedAt = (startStep: number, over: Partial<PatternClip> = {}): PatternClip =>
    ({ id: `p${startStep}`, track: 'bass2', patternSlot: 0, startStep, lengthSteps: STEPS, loop: true, ...over });

interface SongOptions {
    sequences?: Partial<Record<'partA' | 'bass2' | 'kick', PartSequence>>;
    sampler?: PartSequence[];
    arrangement?: Arrangement;
    synthA?: SynthParams;
}
function song({ sequences = { bass2: line() }, sampler, arrangement = createArrangement(64), synthA = synth() }: SongOptions = {}): StemExportInput {
    const pattern = {
        partA: EMPTY, partB: EMPTY, bass2: EMPTY, kick: EMPTY, snare: EMPTY, closedHat: EMPTY, openHat: EMPTY,
        sampler: Array.from({ length: 8 }, (_, bank) => sampler?.[bank] ?? EMPTY), ...sequences,
    };
    return {
        songStructure: [],
        arrangement,
        trackStorage: Object.fromEntries(Object.entries(pattern).map(([track, seq]) => [track, [seq]])),
        currentPattern: pattern,
        tempo: TEMPO,
        stepCount: STEPS,
        params: {
            synthA, synthB: synth(),
            bass2: {
                waveform: '303-saw', pitch: 0, cutoff: 1600, resonance: 12, decay: 0.4, accent: 0.7, envMod: 0.6, drive: 0.2,
                volume: 0.8, pan: 0, filterMode: 'lp', model303: 'stock-open303',
            },
            kick: {}, snare: {}, closedHat: {}, openHat: {}, sampler: Array.from({ length: 8 }, () => ({})),
        },
        engines: { pyodide: {} },
        noteFx: {},
        automationLanes: [],
    } as unknown as StemExportInput;
}
const request = (input: StemExportInput, over: Partial<FreezeTrackRequest> = {}): FreezeTrackRequest =>
    ({ input, track: 'bass2', songMode: false, slot: 0, ...over });

/** The part's stem over the whole timeline, by the stem export's own renderer. */
async function stemOf(input: StemExportInput, sampleRate: number, songMode: boolean): Promise<AudioBuffer> {
    const parts = createSongParts(input, { sampleRate, useSongMode: songMode, liveMaster: false });
    return createStem303Renderer({ tempo: TEMPO, sampleRate, lanes: [], laneTimeline: parts.laneTimeline }).render(parts.synthRequest('bass2'));
}

const audioClips = () => arrangementStore.getSnapshot().clips.filter((c): c is AudioClip => c.kind === 'audio');
const peakOf = (x: Float32Array) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

beforeEach(() => {
    vi.stubGlobal('OfflineAudioContext', function (channels: number, length: number, sampleRate: number) {
        return { length, sampleRate, numberOfChannels: channels, createBuffer: bufferOf };
    });
    const answer = (fill: number): RenderFn => (...args) => {
        const { sequence, tempo, sampleRate } = args.at(-1) as { sequence: PartSequence; tempo: number; sampleRate: number };
        return Promise.resolve(bufferOf(2, Math.ceil(sequence.steps.length * (15 / tempo) * sampleRate), sampleRate, fill));
    };
    renderers.synth.mockReset().mockImplementation(answer(0.25));
    renderers.drum.mockReset().mockImplementation(answer(0.5));
    renderers.bank.mockReset();
    freezeCalls.mockReset();
    graph.options.length = 0;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    arrangementStore.reset();
    audioTrackStore.reset();
    mixerStore.reset();
    startLiveProject();
});
afterEach(() => {
    stopLiveProject();
    arrangementStore.reset();
    audioTrackStore.reset();
    mixerStore.reset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('a frozen 303 part', () => {
    it('is the stem of the part, rendered dry by freezeThroughPatch with part303', async () => {
        const input = song();
        const frozen = await renderFrozenTrack(request(input));
        expect(freezeCalls).toHaveBeenCalledTimes(1);
        expect(freezeCalls.mock.calls[0][0]).toMatchObject({
            masterChain: 'dry', sampleRate: frozen.sampleRate,
            part303: { track: 'bass2', params: input.params.bass2, tempo: TEMPO, noteFxActive: false },
        });
        // Dry: the clip goes through the live master when it plays, so nothing of it is in the audio.
        expect(graph.options[0]).toMatchObject({ patch: { id: 'freeze-dry' }, wam2: null, loudness: { enabled: false } });

        const stem = await stemOf(input, frozen.sampleRate, false);
        expect(frozen.channels[0].length).toBe(songStepFrame(STEPS, { tempo: TEMPO, swing: 0 }, frozen.sampleRate));
        frozen.channels.forEach((channel, ch) => expect(channel).toEqual(stem.getChannelData(ch).subarray(0, channel.length)));
        expect(peakOf(frozen.channels[0])).toBeGreaterThan(0.01);
        expect(frozen).toMatchObject({ startStep: 0, lengthSteps: STEPS, notes: [] });
        expect(frozen.voices303).toEqual([expect.objectContaining({ track: 'bass2', route: '303-offline', degraded: false })]);
        expect(renderers.synth).not.toHaveBeenCalled();
    });

    it('plays back from its clip in time with the pattern', async () => {
        const arrangement = placeClip(createArrangement(64), placedAt(STEPS));
        arrangementStore.set(arrangement);
        const input = song({ arrangement });
        const { store } = memoryStore();
        await freezeTrack(request(input), store);

        const [clip] = audioClips();
        expect(clip).toMatchObject({ track: 'audio-1', startStep: STEPS, lengthSteps: STEPS, offsetFrames: 0, gainDb: 0, warp: 'off' });
        const info = (await store.info(clip.mediaId))!;
        const { sampleRate } = info;
        const clock = { tempo: TEMPO, swing: 0 };
        const { tracks, missingMedia } = await renderAudioTracksOffline({
            arrangement: arrangementStore.getSnapshot(), tracks: audioTrackStore.getSnapshot().tracks, clock, sampleRate,
            frames: songStepFrame(3 * STEPS, clock, sampleRate),
            loadMedia: async (id) => ({ ...info, channels: (await store.readFrames(id, 0, info.frames))! }),
        });
        expect(missingMedia).toEqual([]);

        const stem = await stemOf(input, sampleRate, false);
        const start = songStepFrame(STEPS, clock, sampleRate);
        const { left } = tracks[0];
        expect(peakOf(left.subarray(0, start))).toBe(0);
        expect(peakOf(left.subarray(start + info.frames))).toBe(0);
        // Up to the declick at the clip's end.
        const body = info.frames - 128;
        let worst = 0;
        for (let i = 0; i < body; i++) worst = Math.max(worst, Math.abs(left[start + i] - stem.getChannelData(0)[i]));
        expect(worst).toBeLessThan(1e-6);
    });

    it('keeps the generic synth where the stem does, and gives the reason', async () => {
        const input = song({ sequences: { bass2: line((i) => (i === 6 ? { retrigger: 3 } : {})) } });
        const frozen = await renderFrozenTrack(request(input));
        expect(renderers.synth).toHaveBeenCalledTimes(1);
        expect(peakOf(frozen.channels[0])).toBe(0.25);
        const [report] = frozen.voices303;
        expect(report).toMatchObject({ route: 'generic-synth', degraded: true });
        expect(frozen.notes).toEqual([`BASS2 (stock-open303) used the generic synth: ${report.notes.join('; ')}`]);
        expect(report.notes[0]).toMatch(/step 7 retriggers/);
    });
});

describe('the span a freeze renders', () => {
    const arrangement = placeClip(placeClip(createArrangement(64), placedAt(0)), placedAt(2 * STEPS));

    it('is the whole song in song mode', async () => {
        const frozen = await renderFrozenTrack(request(song({ arrangement }), { songMode: true }));
        expect(frozen).toMatchObject({ startStep: 0, lengthSteps: 3 * STEPS });
    });

    it('is the LOOP / PUNCH range when one is on, cut from the song on the clip player\'s frames', async () => {
        const input = song({ arrangement: { ...arrangement, range: { startStep: 36, endStep: 44, mode: 'loop' } } });
        const frozen = await renderFrozenTrack(request(input, { songMode: true }));
        expect(frozen).toMatchObject({ startStep: 36, lengthSteps: 8 });
        const stem = await stemOf(input, frozen.sampleRate, true);
        const [from, to] = [36, 44].map((step) => songStepFrame(step, { tempo: TEMPO, swing: 0 }, frozen.sampleRate));
        expect(frozen.channels[0]).toEqual(stem.getChannelData(0).subarray(from, to));
    });

    it('is refused where the track is silent', async () => {
        const between = { ...arrangement, range: { startStep: 20, endStep: 28, mode: 'loop' as const } };
        await expect(renderFrozenTrack(request(song({ arrangement: between }), { songMode: true }))).rejects.toThrow('BASS2 has no notes in the song range');
        await expect(renderFrozenTrack(request(song({ sequences: {} })))).rejects.toThrow('BASS2 has no notes in this pattern');
    });
});

describe('a part that is not a 303', () => {
    it('takes the generic synth of its stem, never the Pyodide freezer', async () => {
        const frozen = await renderFrozenTrack(request(song({ sequences: { partA: line() } }), { track: 'partA' }));
        expect(renderers.synth).toHaveBeenCalledTimes(1);
        expect(renderers.synth.mock.calls[0][1]).toMatchObject({ engines: { pyodide: undefined } });
        expect(frozen).toMatchObject({ voices303: [], notes: [] });
        expect(peakOf(frozen.channels[0])).toBe(0.25);
    });

    it('takes the drum renderer of its stem', async () => {
        const frozen = await renderFrozenTrack(request(song({ sequences: { kick: line() } }), { track: 'kick' }));
        expect(renderers.drum.mock.calls[0][0]).toBe('kick');
        expect(freezeCalls).not.toHaveBeenCalled();
        expect(peakOf(frozen.channels[0])).toBe(0.5);
    });

    it('sums the sampler banks that play', async () => {
        renderers.bank.mockImplementation(({ bankIndex }) => Promise.resolve({ kind: 'rendered', buffer: bufferOf(2, 200_000, 48000, bankIndex === 0 ? 0.25 : 0.5) }));
        const frozen = await renderFrozenTrack(request(song({ sampler: [line(), EMPTY, line()] }), { track: 'sampler' }));
        expect(renderers.bank.mock.calls.map(([options]) => options.bankIndex)).toEqual([0, 2]);
        expect(peakOf(frozen.channels[1])).toBe(0.75);
    });
});

describe('what the audio does not have', () => {
    it('names the swing', async () => {
        const swing = transportMixStore.getSnapshot().swing;
        transportMixStore.setSwing(62);
        try {
            const { notes } = await renderFrozenTrack(request(song()));
            expect(notes).toEqual(['the audio is straight, without the swing']);
        } finally {
            transportMixStore.setSwing(swing);
        }
    });
});

describe('the clip on the song', () => {
    it('undo takes the clip and its track away in one step and leaves the media', async () => {
        const { store, files } = memoryStore();
        expect(audioTrackStore.getSnapshot()).toEqual({ tracks: [], media: {} });
        const { clipId, trackName } = await freezeTrack(request(song()), store);
        const [clip] = audioClips();
        expect(clip.id).toBe(clipId);
        expect(trackName).toBe('Audio 1');
        expect(audioTrackStore.getSnapshot().media[clip.mediaId]).toMatchObject({ name: 'BASS2 (frozen)', channels: 2 });
        expect(liveProject.getSnapshot().entries.map((e) => e.label)).toEqual(['freeze BASS2']);

        liveProject.undo('human');
        expect(audioClips()).toEqual([]);
        expect(audioTrackStore.getSnapshot()).toEqual({ tracks: [], media: {} });
        expect(await store.info(clip.mediaId)).not.toBeNull();
        expect([...files.keys()]).toContain(`media/${clip.mediaId}.f32`);

        liveProject.redo('human');
        expect(audioClips()).toEqual([clip]);
    });

    it('a second freeze goes to the next track and stores the same audio once', async () => {
        const { store, files } = memoryStore();
        await freezeTrack(request(song()), store);
        const stored = files.size;
        await freezeTrack(request(song()), store);
        expect(audioClips().map((c) => c.track)).toEqual(['audio-1', 'audio-2']);
        expect(files.size).toBe(stored);
    });

    it('a failed freeze changes nothing', async () => {
        await expect(freezeTrack(request(song({ sequences: {} })), memoryStore().store)).rejects.toThrow();
        expect(audioTrackStore.getSnapshot()).toEqual({ tracks: [], media: {} });
        expect(liveProject.getSnapshot().entries).toEqual([]);
    });
});

describe('freeAudioTrackAt', () => {
    const audio = (track: AudioClip['track'], startStep: number): AudioClip =>
        ({ kind: 'audio', id: `${track}-${startStep}`, track, mediaId: 'a'.repeat(64), startStep, lengthSteps: 16, offsetFrames: 0, gainDb: 0, warp: 'off' });
    const tracks = (n: number): AudioTrackState => {
        let state = EMPTY_AUDIO_TRACK_STATE;
        for (let i = 0; i < n; i++) state = addAudioTrack(state).state;
        return state;
    };

    it('takes a track with no clips, then a new one', () => {
        const two = tracks(2);
        const withClip = placeClip(createArrangement(64), audio('audio-1', 32));
        expect(freeAudioTrackAt(two, withClip, 0, 16)).toEqual({ state: two, id: 'audio-2' });
        const added = freeAudioTrackAt(tracks(1), withClip, 0, 16);
        expect(added.id).toBe('audio-2');
        expect(added.state.tracks).toHaveLength(2);
    });

    it('with all eight in use, takes one that is empty over the range, or none', () => {
        const eight = tracks(8);
        const full = eight.tracks.reduce((a, t) => placeClip(a, audio(t.id, t.id === 'audio-5' ? 16 : 0)), createArrangement(64));
        expect(freeAudioTrackAt(eight, full, 0, 16).id).toBe('audio-5');
        expect(freeAudioTrackAt(eight, full, 8, 24).id).toBeNull();
    });
});
