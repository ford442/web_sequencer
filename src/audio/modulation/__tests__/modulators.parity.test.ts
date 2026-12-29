/**
 * The song's modulators on a 303 line, live and offline (docs/automation.md,
 * "Modulators"): the stem renderer plays the points the live scheduler sends,
 * over the knob, a lane or a lock alike, and a song without modulators renders
 * to the samples it always did.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { uniformStepTiming } from '@/arrangement/stepTiming';
import { render303FreezeOffline } from '@/audio/OfflineRenderer';
import { AutomationScheduler } from '@/audio/automation/AutomationScheduler';
import type { LaneTimeline } from '@/audio/automation/laneResolver';
import { resolveOffline303Automation } from '@/audio/offline/offlineLaneAutomation';
import type { Offline303ParamPoint, Offline303Params } from '@/audio/offline/OfflineOpen303Engine';
import { NEUTRAL_MIXER } from '@/audio/mixer/model';
import type { Open303Manager } from '@/engines/Open303Manager';
import { locksAt, setLocks } from '@/sequencer/paramLocks/locks';
import { modulationStore } from '@/stores/modulationStore';
import type { LfoSource, ModDestination, Note, PartSequence, SongModulation, SynthParams, UnifiedAutomationLane } from '@/types';
import { noteToMidi } from '@/utils/musicTheory';
import { createStem303Renderer, part303OfflineParams } from '@/utils/stemExport303';
import { modBases, type ModBaseSources } from '../bases';
import { createModSource } from '../model';
import { withModulation } from '../offline';

const STEPS = 32;
const TEMPO = 120;
const STEP = 60 / TEMPO / 4;
const RATE = 44100;
const PATCH = {
    waveform: '303-saw', pitch: 0, filterCutoff: 3200, filterResonance: 8, filterMode: 0, attack: 0.01, decay: 0.6,
    sustain: 0, release: 0.1, length: STEP, volume: 0.8, delayTime: 0, delayFeedback: 0, delayMix: 0, model303: 'stock-open303',
} as SynthParams;
const KNOB = PATCH.filterCutoff / 8000;

/** The same note on every step, so only the cutoff changes how bright a step is. */
const LINE: PartSequence = { steps: Array.from({ length: STEPS }, (): Note => ({ note: 'A1', velocity: 0.7, length: 1 })) };

const lfo = (over: Partial<LfoSource> = {}, destination: Partial<ModDestination> = {}): SongModulation => ({
    seed: 5,
    sources: [{
        ...createModSource('lfo', 'a') as LfoSource, division: '1 bar',
        destinations: [{ target: 'synthB', parameter: 'filterCutoff', depth: 0.35, ...destination }], ...over,
    }],
});
const lane = (parameter: string, value: number): UnifiedAutomationLane => ({
    id: parameter, target: 'synthB', parameter, name: parameter, points: [{ step: 0, value }],
    interpolation: 'step', source: 'recorded', scope: 'song', enabled: true,
});

const mixer = NEUTRAL_MIXER;
const bases: ModBaseSources = { patch: () => PATCH, mixer, pcf: null };
const noteOn = (sequence: PartSequence) => (track: string, step: number) => track === 'partB' && !!sequence.steps[step];

const timelineFor = (modulation: SongModulation | null, sequence: PartSequence): LaneTimeline => withModulation(
    { totalSteps: STEPS, stepCount: STEPS, songMode: false },
    { ...bases, modulation, timing: uniformStepTiming(STEP, TEMPO), stepsPerBar: 16, noteOn: noteOn(sequence) },
);

/** What the live scheduler sends the 303 for the line, as a pattern for the offline engine. */
function live(modulation: SongModulation | null, sequence = LINE, lanes: UnifiedAutomationLane[] = []) {
    modulationStore.set(modulation);
    const FIELDS: Record<string, keyof Offline303Params> = { setCutoff: 'cutoff', setResonance: 'resonance' };
    const paramSteps: Array<Partial<Offline303Params>> = Array.from({ length: STEPS }, () => ({}));
    const paramPoints: Offline303ParamPoint[] = [];
    const manager = {
        isBass1Ready: () => true, isBass2Ready: () => true, isLead303Ready: () => true, scheduleSlideAtTime: vi.fn(),
        scheduleParamAtTime: (_voice: string, func: string, value: number, time: number) => {
            const step = time / STEP;
            const whole = Math.round(step);
            if (Math.abs(step - whole) < 1e-6) Object.assign(paramSteps[whole], { [FIELDS[func]]: value });
            else paramPoints.push({ step, params: { [FIELDS[func]]: value } });
        },
    };
    const scheduler = new AutomationScheduler({ currentTime: 0 } as AudioContext, manager as unknown as Open303Manager);
    for (let step = 0; step < STEPS; step++) {
        const time = step * STEP;
        scheduler.beginStep({ pos: step, seconds: time, length: STEP, stepsPerBar: 16, step, time, noteOn: (track) => noteOn(sequence)(track, step) }, modBases(bases));
        scheduler.scheduleStep(lanes, [{ target: 'synthB', patch: PATCH, locks: locksAt(sequence, step) }], step, STEP, time);
    }
    return { paramSteps, paramPoints };
}

const cutoffs = (steps: ReadonlyArray<Partial<Offline303Params> | null | undefined> | undefined) => (steps ?? []).map((s) => s?.cutoff);

beforeEach(() => {
    // No worker answers here: the freeze renderer then runs in-process.
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('OfflineAudioContext', class {
        createBuffer(channels: number, length: number, sampleRate: number) {
            const data = Array.from({ length: channels }, () => new Float32Array(length));
            return { length, sampleRate, numberOfChannels: channels, duration: length / sampleRate, getChannelData: (ch: number) => data[ch] };
        }
    });
});
afterEach(() => {
    vi.unstubAllGlobals();
    modulationStore.set(null);
});

/** The exported stem of the line, as `renderStemFiles` makes it. */
async function stem(laneTimeline: LaneTimeline, sequence = LINE, lanes: UnifiedAutomationLane[] = [], params = PATCH): Promise<Float32Array> {
    const buffer = await createStem303Renderer({ tempo: TEMPO, sampleRate: RATE, lanes, laneTimeline }).render({
        track: 'partB', params, sequence, noteFxActive: false,
        generic: () => Promise.reject(new Error('the generic synth was used')),
    });
    return buffer.getChannelData(0);
}

/** The line played with what the scheduler sent. */
async function liveAudio(sent: ReturnType<typeof live>): Promise<Float32Array> {
    const { buffer } = await render303FreezeOffline({ model303: PATCH.model303 }, {
        steps: LINE.steps.map((n) => ({ note: noteToMidi(n!.note)!, velocity: Math.round(n!.velocity * 127) })),
        tempo: TEMPO, stepDurationSec: STEP, exactStepTiming: true, params: part303OfflineParams('partB', PATCH), ...sent,
    }, { sync: true, sampleRate: RATE });
    return buffer;
}

/** Spectral centroid of `samples[from, to)` in Hz. */
function centroid(samples: Float32Array, from: number, to: number): number {
    const size = 1024;
    let weighted = 0;
    let total = 0;
    for (let start = from; start + size <= to; start += size) {
        for (let bin = 1; bin < size / 4; bin++) {
            let re = 0;
            let im = 0;
            for (let i = 0; i < size; i++) {
                const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
                re += samples[start + i] * w * Math.cos((2 * Math.PI * bin * i) / size);
                im -= samples[start + i] * w * Math.sin((2 * Math.PI * bin * i) / size);
            }
            const magnitude = Math.hypot(re, im);
            weighted += magnitude * bin;
            total += magnitude;
        }
    }
    return total > 0 ? (weighted / total) * (RATE / size) : 0;
}

describe('a synced triangle on a 303\'s cutoff', () => {
    it('makes the exported line brighter and darker once per period', async () => {
        const samples = await stem(timelineFor(lfo(), LINE));
        const flat = await stem(timelineFor(null, LINE));
        const perBeat = (audio: Float32Array) => Array.from({ length: 8 }, (_, beat) => {
            // The step the triangle's zero, top, zero and bottom fall on.
            const from = Math.round(beat * 4 * STEP * RATE);
            return centroid(audio, from, from + Math.round(STEP * RATE));
        });
        const [zero, top, half, bottom, ...second] = perBeat(samples);
        for (const [up, middle, down] of [[top, zero, bottom], [top, half, bottom], [second[1], second[0], second[3]], [second[1], second[2], second[3]]]) {
            expect(up).toBeGreaterThan(middle * 1.15);
            expect(middle).toBeGreaterThan(down * 1.15);
        }
        const still = perBeat(flat).slice(1);
        expect(Math.max(...still) / Math.min(...still)).toBeLessThan(1.1);
    });

    it('sounds the same live and exported', async () => {
        const samples = await stem(timelineFor(lfo(), LINE));
        const played = await liveAudio(live(lfo()));
        const frames = Math.min(samples.length, played.length);
        expect(frames).toBeGreaterThanOrEqual(Math.floor(STEPS * STEP * RATE));
        let worst = 0;
        for (let i = 0; i < frames; i++) worst = Math.max(worst, Math.abs(samples[i] - played[i]));
        // The tolerance of the lane and lock parity tests.
        expect(worst).toBeLessThan(1e-6);
    });
});

describe('the base a modulator moves', () => {
    const TOP = 4; // the triangle's top: base + depth
    const offline = (modulation: SongModulation | null, sequence = LINE, lanes: UnifiedAutomationLane[] = []) =>
        resolveOffline303Automation(lanes, timelineFor(modulation, sequence), 'synthB', { part: { patch: PATCH, sequence } });

    it.each([
        ['the knob', LINE, [], KNOB],
        ['a lane', LINE, [lane('filterCutoff', 0.2)], 0.2],
        ['a lane under its other name', LINE, [lane('cutoff', 0.2)], 0.2],
        ['a lock over a lane', setLocks('partB', LINE, 'filterCutoff', [[TOP, 0.55]]), [lane('filterCutoff', 0.2)], 0.55],
    ])('is %s', (_name, sequence, lanes, base) => {
        const off = offline(lfo(), sequence, lanes);
        const on = live(lfo(), sequence, lanes);
        expect(off.paramSteps?.[TOP]?.cutoff).toBeCloseTo(base + 0.35, 6);
        expect(on.paramSteps[TOP].cutoff).toBeCloseTo(base + 0.35, 6);
        // The step after a lock moves from what plays there again.
        const next = lanes.length > 0 ? 0.2 : KNOB;
        expect(on.paramSteps[TOP + 1].cutoff).toBeCloseTo(next + 0.35 * 0.75, 6);

        // Every point of every step, live as offline.
        cutoffs(on.paramSteps).forEach((value, step) => expect(value, `step ${step}`).toBeCloseTo(off.paramSteps![step]!.cutoff!, 9));
        expect(on.paramPoints).toHaveLength(off.paramPoints!.length);
        on.paramPoints.forEach((point, i) => {
            expect(point.step).toBeCloseTo(off.paramPoints![i].step, 6);
            expect(point.params.cutoff).toBeCloseTo(off.paramPoints![i].params.cutoff!, 9);
        });
        expect(off.report.applied).toEqual([expect.stringMatching(/^synthB\.(filterC|c)utoff$/)]);
    });

    it('is never written to: the song is what it was', () => {
        const sequence = setLocks('partB', LINE, 'filterCutoff', [[TOP, 0.55]]);
        const lanes = [lane('filterCutoff', 0.2)];
        const before = JSON.stringify([sequence, lanes, PATCH, mixer]);
        live(lfo(), sequence, lanes);
        offline(lfo(), sequence, lanes);
        expect(JSON.stringify([sequence, lanes, PATCH, mixer])).toBe(before);
    });
});

describe('a song nothing modulates', () => {
    it.each([
        ['has no modulators', null],
        ['has one at depth 0', lfo({}, { depth: 0 })],
        ['has one switched off', lfo({ enabled: false })],
    ])('renders and plays what it did when it %s', async (_name, modulation) => {
        const lanes = [lane('filterCutoff', 0.6)];
        const plain: LaneTimeline = { totalSteps: STEPS, stepCount: STEPS, songMode: false };
        expect(timelineFor(modulation, LINE).modLayer).toBeUndefined();
        expect(await stem(timelineFor(modulation, LINE), LINE, lanes)).toEqual(await stem(plain, LINE, lanes));
        const sent = live(modulation, LINE, lanes);
        expect(sent.paramPoints).toEqual([]);
        expect(sent).toEqual(live(null, LINE, lanes));
    });
});
