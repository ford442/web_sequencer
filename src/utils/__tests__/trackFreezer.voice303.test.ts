/**
 * A frozen 303 part sounds like the part's stem (trackFreezer.ts →
 * stemExport303.ts): `freezeThroughPatch` with `part303` renders it through the
 * voice it selected, with the stem's engine resolution, knob mapping, rests,
 * slides, lengths, lanes and drive — the samples are the stem's, not merely
 * close. Where the stem route keeps the generic synth the freeze does too
 * (`schedule`) and says why in `voices303`; a track that is not a 303 part is
 * `schedule` alone, as before.
 *
 * The offline graph is a recording stand-in (`renderThroughOfflineGraph`): this
 * file is about what the freeze hands the graph, and the compiler has its own
 * tests. The 303 engines are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Bass2Params, Note, PartSequence, SynthParams, UnifiedAutomationLane } from '../../types';
import type { LaneTimeline } from '../../audio/automation/laneResolver';
import type { CompiledOfflineGraph } from '../../audio/offline/compileOfflineGraph';

type Freeze303 = (...args: unknown[]) => Promise<unknown>;
/** `render303FreezeOffline` as the stem route calls it; the first argument is the real implementation. */
const render303 = vi.hoisted(() => vi.fn<(actual: Freeze303, ...args: unknown[]) => Promise<unknown>>());
vi.mock('../../audio/OfflineRenderer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../audio/OfflineRenderer')>();
    return { ...actual, render303FreezeOffline: (...args: unknown[]) => render303(actual.render303FreezeOffline as Freeze303, ...args) };
});

interface FakeSource {
    buffer: AudioBuffer | null;
    connectedTo: unknown;
    startedAt: number | null;
    connect(node: unknown): void;
    start(when: number): void;
}
const graph = vi.hoisted(() => ({ sources: [] as unknown[], input: { id: 'master-fx-input' } }));
vi.mock('../../audio/offline/compileOfflineGraph', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../audio/offline/compileOfflineGraph')>();
    return {
        ...actual,
        renderThroughOfflineGraph: async (options: { sampleRate?: number; schedule: (compiled: CompiledOfflineGraph) => void | Promise<void> }) => {
            const context = {
                sampleRate: options.sampleRate ?? 44100,
                createBufferSource: (): FakeSource => {
                    const source: FakeSource = {
                        buffer: null, connectedTo: null, startedAt: null,
                        connect(node) { source.connectedTo = node; },
                        start(when) { source.startedAt = when; },
                    };
                    graph.sources.push(source);
                    return source;
                },
            };
            await options.schedule({ context, input: graph.input } as unknown as CompiledOfflineGraph);
            return { buffer: (graph.sources[0] as FakeSource | undefined)?.buffer ?? null, report: { rendered: true } };
        },
    };
});

import { freezeThroughPatch, type FreezePart303 } from '../trackFreezer';
import { createStem303Renderer } from '../stemExport303';
import { resetOfflineOpenrb338 } from '../../audio/offline/OfflineOpenrb338Engine';

const RATE = 44100;
const STEPS = 16;
const TEMPO = 120;

/** Node has no OfflineAudioContext: an AudioBuffer here only needs channels to hold samples. */
function stubOfflineAudioContext(): void {
    vi.stubGlobal('OfflineAudioContext', function (channels: number, length: number, sampleRate: number) {
        return {
            length,
            sampleRate,
            numberOfChannels: channels,
            createBuffer: (ch: number, len: number, rate: number) => {
                const data = Array.from({ length: ch }, () => new Float32Array(len));
                return { length: len, sampleRate: rate, numberOfChannels: ch, getChannelData: (c: number) => data[c] } as unknown as AudioBuffer;
            },
        };
    });
}

function note(name: string, over: Partial<Note> = {}): Note {
    return { note: name, velocity: 0.9, ...over };
}

/** Notes, rests, a slide, a held note and a per-note drive: what a real part has and the generic synth drops. */
function pattern(over: (index: number) => Partial<Note> = () => ({})): PartSequence {
    const names = ['C2', 'C2', 'D#2', 'G2'];
    const steps: Array<Note | null> = Array.from({ length: STEPS }, (_, i) => note(names[i % names.length], over(i)));
    steps[3] = null;
    steps[7] = null;
    steps[5] = note('D#2', { slide: true, length: 2, ...over(5) });
    steps[10] = note('G2', { velocity: 1, drive: 0.6, ...over(10) });
    return { steps };
}

function synth(over: Partial<SynthParams> = {}): SynthParams {
    return {
        waveform: '303-saw', pitch: 0, filterCutoff: 2800, filterResonance: 8, attack: 0.01, decay: 0.4, sustain: 0.5,
        release: 0.1, length: 0.25, volume: 0.9, drive: 0.3, delayTime: 0, delayFeedback: 0, delayMix: 0,
        model303: 'stock-open303',
        ...over,
    } as SynthParams;
}

const BASS2 = {
    waveform: '303-sqr', pitch: 0, cutoff: 1600, resonance: 12, decay: 0.4, accent: 0.7, envMod: 0.6, drive: 0.2,
    volume: 0.8, pan: 0, filterMode: 'lp', model303: 'stock-open303',
} as unknown as Bass2Params;

const TIMELINE = { totalSteps: STEPS, stepCount: STEPS, songMode: false } as LaneTimeline;

const lane = (over: Partial<UnifiedAutomationLane> = {}): UnifiedAutomationLane => ({
    id: 'l', target: 'synthB', parameter: 'filterCutoff', name: 'lane',
    points: [{ step: 0, value: 0 }, { step: 15, value: 1 }],
    interpolation: 'linear', source: 'ai', scope: 'song', enabled: true,
    ...over,
});

function part(over: Partial<FreezePart303> = {}): FreezePart303 {
    return {
        track: 'partB', params: synth(), sequence: pattern(), noteFxActive: false,
        tempo: TEMPO, lanes: [], laneTimeline: TIMELINE,
        ...over,
    };
}

/** The part's stem, as `renderStemFiles` renders it (`createStem303Renderer`). */
async function stemOf(p: FreezePart303) {
    const renderer = createStem303Renderer({ tempo: p.tempo, sampleRate: RATE, lanes: p.lanes, laneTimeline: p.laneTimeline });
    const buffer = await renderer.render({
        track: p.track, params: p.params, sequence: p.sequence, noteFxActive: p.noteFxActive,
        generic: () => Promise.reject(new Error('the stem took the generic synth')),
    });
    return { buffer, reports: renderer.reports };
}

async function freeze(p: FreezePart303 | undefined) {
    const schedule = vi.fn();
    const result = await freezeThroughPatch({ durationSeconds: 2, sampleRate: RATE, schedule, part303: p });
    const sources = graph.sources as FakeSource[];
    return { result, schedule, sources };
}

const channels = (buffer: AudioBuffer) => [Array.from(buffer.getChannelData(0)), Array.from(buffer.getChannelData(1))];
const peak = (x: Float32Array): number => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

/** The real engines on this thread: the export's worker pool has no place in a unit test (the stem and the freeze both get it). */
function useInlineRender(): void {
    render303.mockImplementation((actual, voice, pattern, options) => actual(voice, pattern, { ...(options as object), sync: true }));
}

beforeEach(() => {
    stubOfflineAudioContext();
    useInlineRender();
    graph.sources.length = 0;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    render303.mockReset();
    resetOfflineOpenrb338();
});

describe('a 303 part frozen through the patch', () => {
    it.each([
        ['SYNTH B on Stock Open303', () => part()],
        ['SYNTH A square wave on high-fid CPU, with TUNE', () => part({ track: 'partA', params: synth({ waveform: '303-sqr', model303: 'highfid-cpu', pitch: 3 }) })],
        ['BASS 2', () => part({ track: 'bass2', params: BASS2 })],
    ])('is the stem of the same part, sample for sample: %s', async (_name, make) => {
        const p = make();
        const stem = await stemOf(p);
        const { result, schedule, sources } = await freeze(p);

        expect(schedule).not.toHaveBeenCalled();
        expect(sources).toHaveLength(1);
        expect(sources[0]).toMatchObject({ connectedTo: graph.input, startedAt: 0 });
        const frozen = sources[0].buffer!;
        expect(frozen.length).toBe(stem.buffer.length);
        expect(frozen.sampleRate).toBe(RATE);
        expect(channels(frozen)).toEqual(channels(stem.buffer));
        expect(peak(frozen.getChannelData(0))).toBeGreaterThan(0.01);
        expect(result.voices303).toEqual(stem.reports);
        expect(result.voices303).toEqual([expect.objectContaining({ route: '303-offline', renderedBy: p.params.model303, degraded: false })]);
        expect(result.report).toEqual({ rendered: true });
    });

    it('reads the part\'s TUNE, as the stem does', async () => {
        const plain = await freeze(part());
        const tuned = await freeze(part({ params: synth({ pitch: 12 }) }));
        expect(tuned.result.voices303).toHaveLength(1);
        expect(Array.from(tuned.sources[1].buffer!.getChannelData(0))).not.toEqual(Array.from(plain.sources[0].buffer!.getChannelData(0)));
    });

    it('plays the song\'s lanes as the stem does', async () => {
        const withLane = part({ lanes: [lane()] });
        const stem = await stemOf(withLane);
        const { sources } = await freeze(withLane);
        expect(channels(sources[0].buffer!)).toEqual(channels(stem.buffer));

        const without = await freeze(part());
        expect(Array.from(without.sources[1].buffer!.getChannelData(0))).not.toEqual(Array.from(sources[0].buffer!.getChannelData(0)));
    });

    it('renders the voice the part selected, and says when that is not the real one', async () => {
        const stock = await freeze(part());
        const highFid = await freeze(part({ params: synth({ model303: 'highfid-cpu' }) }));
        const jc = await freeze(part({ params: synth({ model303: 'jc303' }) }));
        expect(highFid.result.voices303[0]).toMatchObject({ voice: 'highfid-cpu', renderedBy: 'highfid-cpu', degraded: false });
        expect(Array.from(highFid.sources[1].buffer!.getChannelData(0))).not.toEqual(Array.from(stock.sources[0].buffer!.getChannelData(0)));
        expect(jc.result.voices303[0]).toMatchObject({ voice: 'jc303', route: '303-offline', renderedBy: 'stock-open303', degraded: true });
        expect(jc.result.voices303[0].notes.join(' ')).toMatch(/no authentic jc303/);
    });
});

describe('where the stem route keeps the generic synth, the freeze does too, and says why', () => {
    const reasonCases: Array<[string, FreezePart303, RegExp]> = [
        ['a note FX chain', part({ noteFxActive: true }), /note FX chain is active/],
        ['microtiming', part({ sequence: pattern((i) => (i === 0 ? { microtiming: 0.25 } : {})) }), /step 1 has microtiming/],
        ['a ratchet', part({ sequence: pattern((i) => (i === 6 ? { retrigger: 3 } : {})) }), /step 7 retriggers/],
        ['a filter / distortion stage the 303 has none of', part({ params: synth({ filterType: 'hp', distortionSource: 'cpp' } as Partial<SynthParams>) }), /the part sets filter type hp/],
    ];

    it.each(reasonCases)('%s', async (_name, p, reason) => {
        const stemReason = (async () => {
            const renderer = createStem303Renderer({ tempo: p.tempo, sampleRate: RATE, lanes: p.lanes, laneTimeline: p.laneTimeline });
            await renderer.render({ track: p.track, params: p.params, sequence: p.sequence, noteFxActive: p.noteFxActive, generic: () => Promise.resolve({} as AudioBuffer) });
            return renderer.reports;
        })();

        const { result, schedule, sources } = await freeze(p);
        expect(schedule).toHaveBeenCalledTimes(1);
        expect(sources).toHaveLength(0);
        expect(result.voices303).toEqual(await stemReason);
        expect(result.voices303).toEqual([expect.objectContaining({ route: 'generic-synth', renderedBy: 'generic-synth', degraded: true })]);
        expect(result.voices303[0].notes[0]).toMatch(reason);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('generic synth used'));
    });

    it('a 303 render that fails', async () => {
        render303.mockRejectedValue(new Error('boom'));
        const { result, schedule, sources } = await freeze(part());
        expect(schedule).toHaveBeenCalledTimes(1);
        expect(sources).toHaveLength(0);
        expect(result.voices303).toEqual([expect.objectContaining({ route: 'generic-synth', degraded: true, notes: ['the 303 render failed: boom'] })]);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('generic synth used: the 303 render failed: boom'));
    });

    it('a render with non-finite samples', async () => {
        render303.mockImplementation(async (actual, voice, pattern, options) => {
            const out = await actual(voice, pattern, { ...(options as object), sync: true }) as { buffer: Float32Array };
            out.buffer[100] = Number.NaN;
            return out;
        });
        const { result, schedule } = await freeze(part());
        expect(schedule).toHaveBeenCalledTimes(1);
        expect(result.voices303[0]).toMatchObject({ route: 'generic-synth', notes: ['the 303 render failed: non-finite samples in the render'] });
    });
});

describe('a track that the 303 route does not own', () => {
    it('is the generic schedule alone: not a 303 waveform, nothing to voice, or no part given', async () => {
        const cases: Array<FreezePart303 | undefined> = [
            part({ params: synth({ waveform: 'sawtooth' }) }),
            part({ sequence: { steps: Array.from({ length: STEPS }, () => null) } }),
            undefined,
        ];
        for (const p of cases) {
            graph.sources.length = 0;
            render303.mockClear();
            const { result, schedule, sources } = await freeze(p);
            expect(schedule).toHaveBeenCalledTimes(1);
            expect(schedule.mock.calls[0][0]).toMatchObject({ input: graph.input });
            expect(sources).toHaveLength(0);
            expect(render303).not.toHaveBeenCalled();
            expect(result.voices303).toEqual([]);
        }
    });
});
