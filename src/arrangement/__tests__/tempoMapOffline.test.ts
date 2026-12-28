/**
 * An offline render of a song whose tempo changes (#1828): every hit of a click
 * track lands within a sample of the tempo map's time in every renderer, and a
 * song without tempo events is timed by exactly the arithmetic it always was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NUM_STEPS } from '@/constants';
import type { Note, PartSequence, SynthParams } from '@/types';
import type { SongTempoMap } from '@/types/song';
import { createArrangement, placeClip } from '../model';
import { songStepClock } from '@/audio/audioTracks/clipTiming';
import { songStepFrame } from '@/audio/audioTracks/renderOffline';
import { patternStepFrames } from '@/audio/offline/OfflineOpen303Engine';
import type { StemExportInput } from '@/utils/stemExportTypes';
import { createSongParts } from '@/utils/songParts';
import { createTempoMap, STEPS_PER_BEAT } from '../tempoMap';
import { mapTimingSource, stepTimeTable, stepTimingOf, uniformStepTiming } from '../stepTiming';
import { CLICK_BARS, CLICK_BPM, CLICK_TEMPO_MAP, expectedStepSeconds } from './clickTrack';

const SR = 48000;
const TOTAL = CLICK_BARS * 16;

/** An OfflineAudioContext that records when each source starts and for how long. */
interface Start { time: number; duration?: number }
let starts: Start[] = [];
let contexts: Array<{ length: number }> = [];

function bufferOf(length: number): AudioBuffer {
    const data = [new Float32Array(length), new Float32Array(length)];
    return { length, numberOfChannels: 2, sampleRate: SR, duration: length / SR, getChannelData: (c: number) => data[c] } as unknown as AudioBuffer;
}

class RecordingContext {
    readonly sampleRate = SR;
    readonly destination = {};
    readonly currentTime = 0;
    readonly length: number;
    readonly numberOfChannels = 2;
    constructor(_channels: number | OfflineAudioContextOptions, length?: number) {
        this.length = typeof _channels === 'object' ? _channels.length : length!;
        contexts.push({ length: this.length });
    }
    private param() {
        const p = { value: 0, setValueAtTime: () => p, linearRampToValueAtTime: () => p, exponentialRampToValueAtTime: () => p, setTargetAtTime: () => p, cancelScheduledValues: () => p };
        return p;
    }
    private node(extra: object = {}) {
        return { connect: (next: unknown) => next, disconnect: () => undefined, gain: this.param(), frequency: this.param(), Q: this.param(), playbackRate: this.param(), detune: this.param(), pan: this.param(), delayTime: this.param(), ...extra };
    }
    createBuffer(_c: number, length: number) { return bufferOf(length); }
    createGain() { return this.node(); }
    createBufferSource() {
        return this.node({ buffer: null, start: (time: number, _offset?: number, duration?: number) => { starts.push({ time, duration }); }, stop: () => undefined });
    }
    startRendering() { return Promise.resolve(bufferOf(this.length)); }
}

vi.mock('@/utils/renderAudio', async (importOriginal) => {
    const hit = () => Promise.resolve(bufferOf(64));
    return { ...await importOriginal<object>(), renderDrumToBuffer: hit, renderSynthToBuffer: hit };
});

const EMPTY: PartSequence = { steps: Array.from({ length: NUM_STEPS }, () => null) };
const click: Note = { note: 'C4', velocity: 1 };
const everyStep: PartSequence = { steps: Array.from({ length: NUM_STEPS }, () => click) };

function clickSong(tempoMap?: SongTempoMap, tempo = CLICK_BPM): StemExportInput {
    const pattern = {
        partA: EMPTY, partB: EMPTY, bass2: EMPTY, kick: everyStep, snare: EMPTY, closedHat: EMPTY, openHat: EMPTY,
        sampler: Array.from({ length: 8 }, () => EMPTY),
    };
    let arrangement = createArrangement(TOTAL);
    arrangement = placeClip(arrangement, { id: 'k', track: 'kick', patternSlot: 0, startStep: 0, lengthSteps: TOTAL, loop: true });
    return {
        songStructure: [], arrangement, currentPattern: pattern, tempo, tempoMap, stepCount: 16,
        trackStorage: Object.fromEntries(Object.entries(pattern).map(([track, seq]) => [track, [seq]])),
        params: { synthA: {} as SynthParams, synthB: {}, bass2: {}, kick: {}, snare: {}, closedHat: {}, openHat: {}, sampler: [] },
        noteFx: {}, automationLanes: [],
    } as unknown as StemExportInput;
}

const originalContext = globalThis.OfflineAudioContext;
beforeEach(() => {
    starts = [];
    contexts = [];
    globalThis.OfflineAudioContext = RecordingContext as unknown as typeof OfflineAudioContext;
});
afterEach(() => { globalThis.OfflineAudioContext = originalContext; });

async function renderedClicks(input: StemExportInput, options: { useSongMode?: boolean; placedAtStep?: number } = {}): Promise<Start[]> {
    const parts = createSongParts(input, { sampleRate: SR, useSongMode: true, liveMaster: false, ...options });
    await parts.renderDrum('kick');
    return starts;
}

describe('a click track of 120 → 90 at bar 5 and a ramp back over bars 9–12', () => {
    const expected = expectedStepSeconds(TOTAL);

    it('puts every click within one sample of the map', async () => {
        const clicks = await renderedClicks(clickSong(CLICK_TEMPO_MAP));
        expect(clicks).toHaveLength(TOTAL);
        clicks.forEach((c, step) => expect(Math.abs(c.time - expected[step]) * SR).toBeLessThan(1));
        // Long enough for the slower bars: the render does not stop at the constant tempo's length.
        expect(contexts[0].length).toBe(Math.ceil(expected[TOTAL] * SR));
    });

    it('puts a 303 part and an audio clip on the same frames, to a sample', () => {
        const source = mapTimingSource(CLICK_BPM, CLICK_TEMPO_MAP)!;
        const stepTimes = stepTimeTable(stepTimingOf(source), TOTAL);
        const frame303 = patternStepFrames({ stepTimes, exactStepTiming: true } as Parameters<typeof patternStepFrames>[0], SR);
        // A gate that ends inside a step ends at that share of it.
        expect(frame303(TOTAL - 0.5)).toBe(Math.round(((stepTimes[TOTAL - 1] + stepTimes[TOTAL]) / 2) * SR));
        const clock = songStepClock(CLICK_BPM, 0, createTempoMap(source));
        for (let step = 0; step <= TOTAL; step++) {
            expect(Math.abs(frame303(step) - expected[step] * SR)).toBeLessThan(1);
            expect(Math.abs(songStepFrame(step, clock, SR) - expected[step] * SR)).toBeLessThan(1);
        }
    });

    it('times a pattern render from the song step it will sit on', async () => {
        const from = 8 * 16;
        const clicks = await renderedClicks(clickSong(CLICK_TEMPO_MAP), { useSongMode: false, placedAtStep: from });
        expect(clicks).toHaveLength(16);
        clicks.forEach((c, step) => expect(Math.abs(c.time - (expected[from + step] - expected[from])) * SR).toBeLessThan(1));
    });

    it('plays a pattern on its own at the base tempo', async () => {
        const clicks = await renderedClicks(clickSong(CLICK_TEMPO_MAP), { useSongMode: false });
        expect(clicks.map((c) => c.time)).toEqual(Array.from({ length: 16 }, (_, step) => step * (60 / CLICK_BPM / 4)));
    });
});

describe('a song without tempo events', () => {
    const meterOnly: SongTempoMap = { tempo: [], meter: [{ id: 'm', bar: 2, numerator: 3, denominator: 4 }] };

    it.each([undefined, meterOnly])('is timed bit for bit as before (%#)', async (tempoMap) => {
        const tempo = 133.7;
        const stepSeconds = 60 / tempo / 4;
        const clicks = await renderedClicks(clickSong(tempoMap, tempo));
        // toBe, not toBeCloseTo: the same doubles reach the audio graph.
        clicks.forEach((c, step) => expect(c.time).toBe(step * stepSeconds));
        expect(contexts[0].length).toBe(Math.ceil(TOTAL * stepSeconds * SR));
        const parts = createSongParts(clickSong(tempoMap, tempo), { sampleRate: SR, useSongMode: true, liveMaster: false });
        expect(parts.mapSource).toBeUndefined();
        const perStep = (TOTAL * stepSeconds) / TOTAL;
        for (let step = 0; step < TOTAL; step++) expect(parts.timing.at(step)).toBe(step * perStep);
    });
});

describe('step timing', () => {
    it('spans add up to the distance between their ends', () => {
        const timing = stepTimingOf(mapTimingSource(CLICK_BPM, CLICK_TEMPO_MAP, 24)!);
        expect(timing.at(0)).toBe(0);
        expect(timing.span(10, 90)).toBeCloseTo(timing.at(100) - timing.at(10), 12);
        expect(timing.bpmAt(16 * STEPS_PER_BEAT - 24)).toBe(90);
        expect(uniformStepTiming(0.125, 120).bpmAt(400)).toBe(120);
    });
});
