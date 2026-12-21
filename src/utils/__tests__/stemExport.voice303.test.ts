/**
 * The 303 parts of a stem export render through the voice they selected
 * (stemExport303.ts): each catalog id reaches the 303 renderer, a part the
 * engine cannot play — or a render that fails — keeps the generic synth and
 * says why, everything that is not a 303 part is untouched, and the lanes,
 * mute / solo and note FX the export already honoured still are.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Note, PartSequence, SynthParams, UnifiedAutomationLane } from '../../types';
import { defaultNoteFxChain } from '../../sequencer/noteFx/types';
import { getAvailableTB303Models, normalizeTB303Model } from '../../engines/TB303Models';
import { resolveTB303FreezeJob } from '../../engines/tb303VoiceExtra';

type RenderFn = (...args: unknown[]) => Promise<unknown>;
const renderSynthPattern = vi.fn<RenderFn>();
const renderDrumPattern = vi.fn<RenderFn>();
const renderSamplerBankPattern = vi.fn<RenderFn>();
const audioBufferToWav = vi.fn<(buffer: unknown) => Promise<{ arrayBuffer: () => Promise<ArrayBuffer> }>>();
type Freeze303 = (...args: unknown[]) => Promise<unknown>;
/** `render303FreezeOffline` as the export calls it; the first argument is the real implementation. */
const render303 = vi.fn<(actual: { render303FreezeOffline: Freeze303 }, ...args: unknown[]) => Promise<unknown>>();
const loadVoiceModule = vi.hoisted(() => vi.fn());
const openrbLoader = vi.hoisted(() => vi.fn<(actual: { loadOfflineOpenrb338: () => Promise<unknown> }) => Promise<unknown>>());
const timeline = vi.hoisted(() => ({ value: null as unknown }));

vi.mock('../patternRenderer', () => ({
    bass2ToSynthParams: (b: unknown) => b,
    renderSynthPattern: (...args: unknown[]) => renderSynthPattern(...args),
    renderDrumPattern: (...args: unknown[]) => renderDrumPattern(...args),
    renderSamplerBankPattern: (...args: unknown[]) => renderSamplerBankPattern(...args),
}));
vi.mock('../audioExport', () => ({ audioBufferToWav: (buffer: unknown) => audioBufferToWav(buffer) }));
vi.mock('../zipStore', () => ({ createZipBlob: vi.fn((entries: unknown) => entries) }));
vi.mock('../../audio/loudness', () => ({
    analyzeLoudness: vi.fn(() => ({ lufs: -14 })),
    normalizeToTarget: vi.fn(() => ({ lufs: -14, gainDb: 0 })),
    DEFAULT_LIMITER_SETTINGS: { ceilingDbtp: -1 },
}));
vi.mock('../../audio/offline/mixBus/mixBus', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../audio/offline/mixBus/mixBus')>();
    return { ...actual, createMixBus: () => Promise.resolve(actual.createJsMixBus()) };
});
vi.mock('../songTimeline', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../songTimeline')>();
    return { ...actual, resolveSongTimeline: () => timeline.value };
});
vi.mock('../../engines/Openrb338ModuleLink', () => ({ loadOpenrb338VoiceModule: loadVoiceModule }));
vi.mock('../../audio/offline/OfflineOpenrb338Engine', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../audio/offline/OfflineOpenrb338Engine')>();
    return { ...actual, loadOfflineOpenrb338: () => openrbLoader(actual) };
});
vi.mock('../../audio/OfflineRenderer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../audio/OfflineRenderer')>();
    return { ...actual, render303FreezeOffline: (...args: unknown[]) => render303({ render303FreezeOffline: actual.render303FreezeOffline as Freeze303 }, ...args) };
});

import { exportStemsToZip, renderStemFiles, type StemExportInput, type StemExportReport } from '../stemExport';
import { renderOffline303Pattern, type Offline303PatternData } from '../../audio/offline/OfflineOpen303Engine';
import { render303Offline } from '../../audio/OfflineRenderer';
import { applyOpen303StripDrive } from '../../audio/offline/open303StripDrive';
import { resetOfflineOpenrb338 } from '../../audio/offline/OfflineOpenrb338Engine';
import { OPENRB338_V2_MODEL_ID } from '../../audio-worklets/openrb338';

const SAMPLE_RATE = 44100;
const STEPS = 16;
const OPENRB_WASM = resolve(__dirname, '../../../openrb338/pkg/openrb338.wasm');

function fakeBuffer(length = SAMPLE_RATE): AudioBuffer {
    const data = [new Float32Array(length), new Float32Array(length)];
    return { length, numberOfChannels: 2, sampleRate: SAMPLE_RATE, duration: 1, getChannelData: (ch: number) => data[ch] } as unknown as AudioBuffer;
}

/** A buffer no other call's matches, so a stem can be traced to the render it came from. */
function rampBuffer(seed: number, length = SAMPLE_RATE): AudioBuffer {
    const buffer = fakeBuffer(length);
    for (let ch = 0; ch < 2; ch++) {
        const data = buffer.getChannelData(ch);
        for (let n = 0; n < length; n++) data[n] = ((n * 7 + seed * 131 + ch) % 1000) / 4000;
    }
    return buffer;
}

const originalOfflineAudioContext = globalThis.OfflineAudioContext;

function note(name: string, over: Partial<Note> = {}): Note {
    return { note: name, velocity: 0.9, ...over };
}

/** A full grid of notes: what every offline 303 engine can play. */
function grid(over: (index: number) => Partial<Note> = () => ({})): PartSequence {
    const names = ['C2', 'C2', 'D#2', 'G2'];
    return { steps: Array.from({ length: STEPS }, (_, i) => note(names[i % names.length], over(i))) };
}

const EMPTY: PartSequence = { steps: Array.from({ length: STEPS }, () => null) };

function setTimeline(sequences: Partial<Record<'partA' | 'partB' | 'bass2', PartSequence>>): void {
    timeline.value = {
        totalSteps: STEPS,
        measureCount: 1,
        measureStepCounts: [STEPS],
        sequences: {
            partA: EMPTY, partB: EMPTY, bass2: EMPTY, kick: EMPTY, snare: EMPTY, closedHat: EMPTY, openHat: EMPTY,
            sampler: Array.from({ length: 8 }, () => EMPTY),
            ...sequences,
        },
    };
}

function synth(over: Partial<SynthParams> = {}): SynthParams {
    return {
        waveform: '303-saw', pitch: 0, filterCutoff: 2800, filterResonance: 8, attack: 0.01, decay: 0.4, sustain: 0.5,
        release: 0.1, length: 0.25, volume: 0.9, delayTime: 0, delayFeedback: 0, delayMix: 0,
        ...over,
    };
}

function input(over: Partial<StemExportInput> = {}, params: Partial<Record<string, unknown>> = {}): StemExportInput {
    return {
        isTrackAudible: () => true,
        songStructure: [],
        trackStorage: {} as StemExportInput['trackStorage'],
        currentPattern: {} as StemExportInput['currentPattern'],
        tempo: 120,
        stepCount: STEPS,
        params: {
            synthA: synth({ waveform: 'sawtooth' }), synthB: synth(), bass2: { waveform: '303-saw', cutoff: 2800, resonance: 8, decay: 0.4, accent: 0.6, envMod: 0.3, filterMode: 0, volume: 0.8, pitch: 0 },
            kick: {}, snare: {}, closedHat: {}, openHat: {}, sampler: Array.from({ length: 8 }, () => ({})),
            ...params,
        } as unknown as StemExportInput['params'],
        noteFx: {},
        automationLanes: [],
        ...over,
    };
}

const OPTIONS = { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE, useSongMode: false } as const;

async function exportWith(i: StemExportInput, options: Record<string, unknown> = {}): Promise<{ report: StemExportReport; metadata: { voices303: unknown } }> {
    let report!: StemExportReport;
    const entries = (await exportStemsToZip(i, { ...OPTIONS, ...options, onReport: (r) => { report = r; } })) as unknown as Array<{ path: string; data: Uint8Array }>;
    const metadata = JSON.parse(new TextDecoder().decode(entries.find((e) => e.path === 'metadata.json')!.data)) as { voices303: unknown };
    return { report, metadata };
}

type GenericCall = [SynthParams, { sequence: PartSequence; noteFx?: { chain: unknown }; automation?: Record<string, unknown[] | undefined> }];
/** The generic renderer's call for `track`, found by the sequence it was given. */
function genericCallFor(track: 'partA' | 'partB' | 'bass2'): GenericCall | undefined {
    const sequence = timelineSequence(track);
    return renderSynthPattern.mock.calls.find((c) => (c[1] as { sequence: PartSequence }).sequence === sequence) as GenericCall | undefined;
}

/** The pattern the 303 renderer was handed on call `n`. */
function patternOf(n = 0): Offline303PatternData {
    return render303.mock.calls[n][2] as Offline303PatternData;
}
function voiceOf(n = 0): { model303?: string; engine303?: string } {
    return render303.mock.calls[n][1] as { model303?: string; engine303?: string };
}

/** A 303 render that answers with a constant, the right length, and the freeze job. */
function fakeRender303(): void {
    render303.mockImplementation((...args: unknown[]) => {
        const [, voice, pattern, options] = args as [unknown, never, Offline303PatternData, { sampleRate: number }];
        const frames = Math.round(pattern.steps.length * (pattern.stepDurationSec ?? 0.125) * options.sampleRate);
        return Promise.resolve({ buffer: new Float32Array(frames).fill(0.25), latencyMs: 0, threadCount: 1, oversample: 1, job: resolveTB303FreezeJob(voice) });
    });
}

beforeEach(() => {
    globalThis.OfflineAudioContext = vi.fn().mockImplementation(function (channels: number, length: number) {
        return { createBuffer: (_ch: number, len: number) => fakeBuffer(len), length, numberOfChannels: channels };
    }) as unknown as typeof OfflineAudioContext;
    let rendered = 0;
    renderSynthPattern.mockReset().mockImplementation(() => Promise.resolve(rampBuffer(++rendered)));
    renderDrumPattern.mockReset().mockImplementation(() => Promise.resolve(fakeBuffer()));
    renderSamplerBankPattern.mockReset().mockImplementation(() => Promise.resolve(fakeBuffer()));
    audioBufferToWav.mockReset().mockResolvedValue({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
    render303.mockReset();
    fakeRender303();
    openrbLoader.mockReset().mockResolvedValue({ exports: {} });
    loadVoiceModule.mockReset().mockResolvedValue({ module: null, reason: 'not bundled' });
    resetOfflineOpenrb338();
    setTimeline({});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    globalThis.OfflineAudioContext = originalOfflineAudioContext;
    vi.restoreAllMocks();
});

describe('a 303 part renders through the voice it selected', () => {
    const ids = getAvailableTB303Models({ includeOfflineOnly: true }).map((m) => m.id);

    /** The offline engine each catalog voice sounds through here (openrb module present). */
    function expectedEngine(id: string): { renderedBy: string; degraded: boolean } {
        if (id === 'jc303') return { renderedBy: 'stock-open303', degraded: true };
        if (id === 'live-highfid' || id === 'gpu-highfid') return { renderedBy: 'highfid-cpu', degraded: false };
        return { renderedBy: id, degraded: false };
    }

    it('covers the whole catalog', () => {
        expect(ids).toEqual(expect.arrayContaining(['stock-open303', 'jc303', 'openrb338-vintage', 'openrb338-2.0', 'highfid-cpu', 'gpu-highfid', 'live-highfid']));
    });

    it.each(ids)('%s: SYNTH B hands the 303 renderer that id', async (id) => {
        setTimeline({ partB: grid() });
        const { report } = await exportWith(input({}, { synthB: synth({ model303: id as SynthParams['model303'] }) }));

        expect(render303).toHaveBeenCalledTimes(1);
        expect(voiceOf().model303).toBe(id);
        expect(genericCallFor('partB')).toBeUndefined();
        expect(report.voices303).toEqual([{
            track: 'partB',
            voice: normalizeTB303Model(id),
            route: '303-offline',
            ...expectedEngine(id),
            notes: expect.any(Array) as unknown,
        }]);
    });

    it('SYNTH A and BASS 2 route the same way; each part gets its own voice', async () => {
        setTimeline({ partA: grid(), partB: grid(), bass2: grid() });
        const { report } = await exportWith(input({}, {
            synthA: synth({ model303: 'rebirth-2.0' }),
            synthB: synth({ model303: 'mb33-mkii' }),
            bass2: { waveform: '303-sqr', model303: 'raveolution', cutoff: 2800, resonance: 8, decay: 0.4, accent: 0.6, envMod: 0.3, filterMode: 0, volume: 0.8, pitch: 0 },
        }));
        expect(render303.mock.calls.map((c) => (c[1] as { model303: string }).model303)).toEqual(['rebirth-2.0', 'mb33-mkii', 'raveolution']);
        expect(report.voices303.map((r) => [r.track, r.voice, r.route])).toEqual([
            ['partA', 'rebirth-2.0', '303-offline'], ['partB', 'mb33-mkii', '303-offline'], ['bass2', 'raveolution', '303-offline'],
        ]);
    });

    it('resolves a legacy engine303 song the way the live path does', async () => {
        setTimeline({ partB: grid() });
        const { report } = await exportWith(input({}, { synthB: synth({ engine303: 'jc303' }) }));
        expect(voiceOf()).toMatchObject({ engine303: 'jc303' });
        expect(report.voices303[0].voice).toBe('jc303');
    });

    it('renders at the export rate on the exact step grid, as the knobs, notes and velocities the live voice gets', async () => {
        setTimeline({ partB: grid((i) => ({ velocity: i === 1 ? 0.5 : 0.9 })) });
        await exportWith(input({ tempo: 133 }, { synthB: synth({ waveform: '303-sqr', pitch: 2, filterCutoff: 4000, filterResonance: 10, decay: 0.7, volume: 0.6 }) }), { sampleRate: 48000 });

        const pattern = patternOf();
        expect(render303.mock.calls[0][3]).toEqual({ sampleRate: 48000 });
        expect(pattern.exactStepTiming).toBe(true);
        expect(pattern.stepDurationSec).toBeCloseTo(60 / 133 / 4, 12);
        expect(pattern.steps).toHaveLength(STEPS);
        // TUNE transposes (C2 = 36), velocity is round(v * 127): 0.9 → 114 (accent), 0.5 → 64.
        expect(pattern.steps[0]).toEqual({ note: 38, velocity: 114 });
        expect(pattern.steps[1].velocity).toBe(64);
        expect(pattern.params).toEqual({ waveform: 1, cutoff: 0.5, resonance: 0.5, decay: 0.7, accent: 0.78, envMod: 0, volume: 0.6 });
    });

    it('plays BASS 2 at the velocity the live handler gives it (it never sends the step\'s)', async () => {
        setTimeline({ bass2: grid(() => ({ velocity: 0.3 })) });
        await exportWith(input());
        const pattern = patternOf();
        expect(new Set(pattern.steps.map((s) => s.velocity))).toEqual(new Set([102]));
        expect(pattern.params).toMatchObject({ accent: 0.6, envMod: 0.3, volume: 0.8 });
    });

    it('turns the 303 buffer into the stem: stereo, the export length, in the master sum', async () => {
        setTimeline({ partB: grid() });
        await exportWith(input());
        const partB = audioBufferToWav.mock.calls[1][0] as AudioBuffer;
        expect(partB.numberOfChannels).toBe(2);
        expect(partB.getChannelData(0)[100]).toBe(0.25);
        expect(partB.getChannelData(1)[100]).toBe(0.25);
    });
});

describe('a part the 303 engine cannot play keeps the generic synth, and says why', () => {
    const reasonOf = async (i: StemExportInput, options?: Record<string, unknown>) => {
        const { report } = await exportWith(i, options);
        return report.voices303;
    };

    it('microtiming and ratchets, which a step grid cannot place', async () => {
        // The call is exactly the one the export always made.
        setTimeline({ partB: grid((i) => (i === 0 ? { microtiming: 0.25 } : {})) });
        const i = input({}, { synthB: synth({ model303: 'stock-open303' }) });
        await reasonOf(i);
        expect(genericCallFor('partB')![0]).toBe(i.params.synthB);

        setTimeline({ partA: grid((i) => (i === 0 ? { microtiming: 0.25 } : {})), partB: grid((i) => (i === 6 ? { retrigger: 3 } : {})) });
        const rows = await reasonOf(input({}, { synthA: synth({ model303: 'stock-open303' }), synthB: synth({ model303: OPENRB338_V2_MODEL_ID }) }));
        expect(rows.map((r) => r.notes[0])).toEqual([
            expect.stringMatching(/step 1 has microtiming/),
            expect.stringMatching(/step 7 retriggers/),
        ]);
    });

    it('an active note FX chain, for every voice', async () => {
        const arp = defaultNoteFxChain(9);
        arp.arp.enabled = true;
        setTimeline({ partB: grid() });
        const rows = await reasonOf(input({ noteFx: { partB: arp } }, { synthB: synth({ model303: OPENRB338_V2_MODEL_ID }) }));

        expect(render303).not.toHaveBeenCalled();
        expect(rows[0]).toMatchObject({ route: 'generic-synth', notes: [expect.stringMatching(/note FX chain/)] });
        // …and the generic renderer still gets the chain, as before.
        expect(genericCallFor('partB')![1].noteFx?.chain).toBe(arp);
    });

    it('a filter or distortion stage the 303 voice has none of', async () => {
        setTimeline({ partB: grid() });
        const rows = await reasonOf(input({}, { synthB: synth({ filterSource: 'rust', distortionSource: 'cpp', filterType: 'hp' }) }));
        expect(render303).not.toHaveBeenCalled();
        expect(rows[0].notes[0]).toMatch(/filter type hp, filter source rust, distortion cpp/);
        // The defaults, spelled out, are not a stage.
        setTimeline({ partB: grid() });
        const plain = await reasonOf(input({}, { synthB: synth({ filterSource: 'native', distortionSource: 'none', filterType: 'lp' }) }));
        expect(plain[0].route).toBe('303-offline');
    });

    it('a 303 render that throws', async () => {
        setTimeline({ partB: grid() });
        render303.mockRejectedValue(new Error('boom'));
        const { report, metadata } = await exportWith(input());

        expect(report.voices303).toEqual([expect.objectContaining({ route: 'generic-synth', degraded: true, notes: ['the 303 render failed: boom'] })]);
        expect(metadata.voices303).toEqual(report.voices303);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('generic synth used: the 303 render failed: boom'));
        expect(audioBufferToWav).toHaveBeenCalled(); // the export finished
    });

    it('a render of non-finite samples', async () => {
        setTimeline({ partB: grid() });
        render303.mockResolvedValue({ buffer: new Float32Array([0, Number.NaN]), job: {} });
        const rows = await reasonOf(input());
        expect(rows[0]).toMatchObject({ route: 'generic-synth', notes: [expect.stringMatching(/non-finite/)] });
    });

    it('but an abort is an abort, not a fallback', async () => {
        setTimeline({ partB: grid() });
        const controller = new AbortController();
        render303.mockImplementation(() => {
            controller.abort();
            return Promise.reject(new DOMException('Export cancelled', 'AbortError'));
        });
        await expect(exportWith(input(), { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    });
});

describe('the grid engines play rests and note lengths as their live voices do (#1773)', () => {
    it('a rest is a rest step: nothing reaches the voice, the note before it decays on', async () => {
        setTimeline({ partB: { steps: grid().steps.map((s, i) => (i === 2 ? null : s)) } });
        const { report } = await exportWith(input({}, { synthB: synth({ model303: 'stock-open303' }) }));
        expect(patternOf().steps[2]).toEqual({ note: 0, rest: true });
        expect(report.voices303).toEqual([expect.objectContaining({
            track: 'partB', voice: 'stock-open303', route: '303-offline', renderedBy: 'stock-open303', degraded: false,
        })]);
    });

    it('a note length travels as the step\'s gate, on every voice', async () => {
        for (const model303 of ['jc303', 'rebirth-2.0', 'highfid-cpu', 'live-highfid'] as const) {
            render303.mockClear();
            setTimeline({ partB: grid((i) => (i === 4 ? { length: 2 } : {})) });
            const { report } = await exportWith(input({}, { synthB: synth({ model303 }) }));
            expect(patternOf().steps[4]).toMatchObject({ gate: 2 });
            expect(report.voices303[0].route).toBe('303-offline');
        }
    });

    it('a note still held when the next note starts is released by it, as live (MonoNoteEngine)', async () => {
        setTimeline({ partB: grid((i) => (i === 4 ? { length: 3 } : {})) });
        const { report } = await exportWith(input({}, { synthB: synth({ model303: 'stock-open303' }) }));
        expect(report.voices303[0].route).toBe('303-offline');
    });

    it('a ReBirth rest step (RBS import) is a plain rest: live, its records reach the openrb voice only', async () => {
        const steps = grid().steps.map((s, i) => (i === 2 ? null : s));
        setTimeline({ partB: { steps, rests: steps.map((_, i) => (i === 2 ? { note: 'F2', velocity: 1, length: 0.5 } : null)) } });
        await exportWith(input({}, { synthB: synth({ model303: 'stock-open303' }) }));
        expect(patternOf().steps[2]).toEqual({ note: 0, rest: true });
    });
});

describe('openrb-338 parts have the gate the grid engines lack', () => {
    it('renders rests and note lengths through the module (rest steps, gates)', async () => {
        const steps = grid((i) => (i === 4 ? { length: 2 } : {})).steps.map((s, i) => (i === 2 || i === 5 ? null : s));
        setTimeline({ partB: { steps } });
        const { report } = await exportWith(input({}, { synthB: synth({ model303: OPENRB338_V2_MODEL_ID }) }));

        const pattern = patternOf();
        expect(pattern.steps[2]).toEqual({ note: 0, rest: true });
        expect(pattern.steps[5]).toEqual({ note: 0, rest: true });
        expect(pattern.steps[4]).toMatchObject({ gate: 2 });
        expect(pattern.steps[0].gate).toBeUndefined();
        expect(report.voices303[0]).toMatchObject({ route: '303-offline', renderedBy: OPENRB338_V2_MODEL_ID, degraded: false });
    });

    it('a name that does not parse is silent, as live', async () => {
        setTimeline({ partB: { steps: grid().steps.map((s, i) => (i === 1 ? note('H9') : s)) } });
        await exportWith(input({}, { synthB: synth({ model303: OPENRB338_V2_MODEL_ID }) }));
        expect(patternOf().steps[1]).toEqual({ note: 0, rest: true });
    });

    it('a slid-into note has no gate of its own and a slide needs a note before it', async () => {
        setTimeline({ partB: grid((i) => (i === 0 ? { slide: true } : i === 3 ? { slide: true, length: 3 } : {})) });
        await exportWith(input({}, { synthB: synth({ model303: OPENRB338_V2_MODEL_ID }) }));
        const pattern = patternOf();
        expect(pattern.steps[0].slide).toBe(true); // nothing before it: the engine plays it plain
        expect(pattern.steps[3]).toMatchObject({ slide: true, gate: 3 });
    });

    it('a note still held when the next plain note starts is not a grid: generic, reported', async () => {
        setTimeline({ partB: grid((i) => (i === 4 ? { length: 3 } : {})) });
        const { report } = await exportWith(input({}, { synthB: synth({ model303: OPENRB338_V2_MODEL_ID }) }));
        expect(render303).not.toHaveBeenCalled();
        expect(report.voices303[0].notes[0]).toMatch(/note at step 5 is still held when the note at step 6 starts/);
    });

    it('without the module it is Stock Open303 — what the live part plays — and says so', async () => {
        openrbLoader.mockResolvedValue({ reason: 'not bundled' });
        setTimeline({ partB: grid() });
        const { report } = await exportWith(input({}, { synthB: synth({ model303: OPENRB338_V2_MODEL_ID }) }));
        expect(report.voices303[0]).toMatchObject({
            voice: OPENRB338_V2_MODEL_ID, route: '303-offline', renderedBy: 'stock-open303', degraded: true,
            notes: [expect.stringMatching(/openrb-338 module is unavailable \(not bundled\).*Stock Open303/)],
        });
    });

    it('…and then plays rests as Stock Open303 does live: a plain rest, no ReBirth rest note', async () => {
        openrbLoader.mockResolvedValue({ reason: 'not bundled' });
        setTimeline({ partB: { steps: grid().steps.map((s, i) => (i === 2 ? null : s)) } });
        const { report } = await exportWith(input({}, { synthB: synth({ model303: OPENRB338_V2_MODEL_ID }) }));
        expect(patternOf().steps[2]).toEqual({ note: 0, rest: true });
        expect(report.voices303[0]).toMatchObject({ route: '303-offline', renderedBy: 'stock-open303', degraded: true });
    });

    it('notes that openrb-338 is resampled off 44.1 kHz', async () => {
        setTimeline({ partB: grid() });
        const { report } = await exportWith(input({}, { synthB: synth({ model303: OPENRB338_V2_MODEL_ID }) }), { sampleRate: 48000 });
        expect(report.voices303[0].notes).toEqual([expect.stringMatching(/44\.1 kHz only; at 48000 Hz it is resampled/)]);
    });
});

describe('what is not a 303 part is untouched', () => {
    it('hands the generic renderer exactly what it always got and reports nothing', async () => {
        setTimeline({ partA: grid(), partB: grid() });
        const i = input({}, { synthA: synth({ waveform: 'sawtooth' }), synthB: synth({ waveform: 'rust-saw', model303: 'openrb338-2.0' }) });
        const { report } = await exportWith(i);

        expect(render303).not.toHaveBeenCalled();
        expect(report.voices303).toEqual([]);
        const [a, b] = renderSynthPattern.mock.calls;
        expect(a[0]).toBe(i.params.synthA);
        expect(b[0]).toBe(i.params.synthB);
        expect(a[1]).toMatchObject({ tempo: 120, sampleRate: SAMPLE_RATE, sequence: timelineSequence('partA'), noteFx: undefined, automation: undefined });
        // The stem is that render, sample for sample (the export only fits it to the song's length).
        const rendered = (await renderSynthPattern.mock.results[0].value) as AudioBuffer;
        const stemA = audioBufferToWav.mock.calls[0][0] as AudioBuffer;
        for (let ch = 0; ch < 2; ch++) {
            expect(Array.from(stemA.getChannelData(ch).subarray(0, rendered.length))).toEqual(Array.from(rendered.getChannelData(ch)));
        }
    });

    it('a 303 part with nothing in it renders no 303 and adds no row', async () => {
        setTimeline({});
        const { report } = await exportWith(input());
        expect(render303).not.toHaveBeenCalled();
        expect(report.voices303).toEqual([]);
        expect(renderSynthPattern).toHaveBeenCalledTimes(3);
    });
});

function timelineSequence(track: 'partA' | 'partB' | 'bass2'): PartSequence {
    return (timeline.value as { sequences: Record<string, PartSequence> }).sequences[track];
}

describe('what the export already honoured still is', () => {
    it('mute and solo: a silenced 303 part is not rendered, not reported', async () => {
        setTimeline({ partB: grid(), bass2: grid() });
        const { report } = await exportWith(input({ isTrackAudible: (t) => t !== 'partB' }));
        expect(render303).toHaveBeenCalledTimes(1);
        expect(voiceOf()).toMatchObject({});
        expect(report.voices303.map((r) => r.track)).toEqual(['bass2']);
        const silent = audioBufferToWav.mock.calls[1][0] as AudioBuffer;
        expect(Math.max(...silent.getChannelData(0))).toBe(0);
    });

    const lane = (over: Partial<UnifiedAutomationLane>): UnifiedAutomationLane => ({
        id: 'l', target: 'synthB', parameter: 'filterCutoff', name: 'lane',
        points: [{ step: 0, value: 0 }, { step: 15, value: 1 }],
        interpolation: 'linear', source: 'ai', scope: 'song', enabled: true,
        ...over,
    });

    it('lane automation: the 303 plays its lanes as per-step params, and the report says what it played', async () => {
        setTimeline({ partB: grid() });
        const { report } = await exportWith(input({
            automationLanes: [lane({}), lane({ id: 'd', parameter: 'drive' }), lane({ id: 'a', target: 'synthA' })],
        }));

        const pattern = patternOf();
        expect(pattern.paramSteps).toHaveLength(STEPS);
        expect(pattern.paramSteps![0]).toEqual({ cutoff: 0 });
        expect(pattern.paramSteps![15]).toEqual({ cutoff: 1 });
        // The routed part's rows come from the 303 resolver; the generic one's (SYNTH A, not a 303 here) stay.
        // The drive lane plays through the strip's drive send after the engine.
        expect(report.automation.applied).toEqual(['synthA.filterCutoff', 'synthB.drive', 'synthB.filterCutoff']);
        expect(report.automation.notRendered).toEqual([]);
    });

    it('lane automation on a part that fell back is the pattern renderer\'s, as before', async () => {
        setTimeline({ partB: grid((i) => (i === 2 ? { microtiming: 0.1 } : {})) });
        const { report } = await exportWith(input({ automationLanes: [lane({})] }));
        expect(render303).not.toHaveBeenCalled();
        expect(genericCallFor('partB')![1].automation?.filterCutoff).toHaveLength(STEPS);
        expect(report.automation.applied).toEqual(['synthB.filterCutoff']);
    });

    it('the master sum and the report are those of the stems, 303 or not', async () => {
        setTimeline({ partB: grid() });
        const { report } = await renderStemFiles(input(), { ...OPTIONS });
        expect(report.voices303).toHaveLength(1);
        expect(report.master.channels).toBeGreaterThanOrEqual(1);
        expect(report.sampleRate).toBe(SAMPLE_RATE);
    });
});

describe.skipIf(!existsSync(OPENRB_WASM))('with openrb338.wasm', () => {
    beforeEach(() => {
        const module = new WebAssembly.Module(readFileSync(OPENRB_WASM));
        loadVoiceModule.mockResolvedValue({ module });
        openrbLoader.mockImplementation((actual: { loadOfflineOpenrb338: () => Promise<unknown> }) => actual.loadOfflineOpenrb338());
        // The real renderer, in this thread: happy-dom's Worker never answers.
        vi.stubGlobal('Worker', undefined);
        render303.mockImplementation((actual, ...args) => actual.render303FreezeOffline(...args));
    });
    afterEach(() => vi.unstubAllGlobals());

    it.each(['openrb338-vintage', 'openrb338-2.0'] as const)('%s: the exported stem is render303Offline of the same pattern at 44.1 kHz', async (model) => {
        // Rests, a 2-step gate, an accent, a slide: everything the grid engines cannot play.
        const steps = grid((i) => ({ velocity: i % 4 === 1 ? 0.95 : 0.7, slide: i === 3 || i === 9, ...(i === 6 ? { length: 2 } : {}) }))
            .steps.map((s, i) => (i === 2 || i === 7 || i === 13 ? null : s));
        setTimeline({ partB: { steps } });
        const params = synth({ model303: model, filterCutoff: 3200, filterResonance: 12, decay: 0.45, volume: 0.9 });
        const { entries } = await renderStemFiles(input({}, { synthB: params }), { ...OPTIONS, sampleRate: 44100 });
        expect(entries.some((e) => e.path === 'stems/partB.wav')).toBe(true);
        expect(audioBufferToWav).toHaveBeenCalled();
        const stem = audioBufferToWav.mock.calls[1][0] as AudioBuffer;

        const pattern: Offline303PatternData = {
            tempo: 120,
            stepDurationSec: 60 / 120 / 4,
            exactStepTiming: true,
            params: { waveform: 0, cutoff: 3200 / 8000, resonance: 12 / 20, decay: 0.45, accent: 0.78, envMod: 0, volume: 0.9 },
            steps: steps.map((s, i) => (s === null
                ? { note: 0, rest: true }
                : {
                    note: [36, 36, 39, 43][i % 4],
                    velocity: Math.round((i % 4 === 1 ? 0.95 : 0.7) * 127),
                    ...(i === 3 || i === 9 ? { slide: true } : {}),
                    ...(i === 6 ? { gate: 2 } : {}),
                })),
        };
        const expected = await render303Offline(model, pattern, { sampleRate: 44100 });

        expect(expected.length).toBe(Math.round(STEPS * 0.125 * 44100));
        expect(Math.max(...expected.map(Math.abs))).toBeGreaterThan(0.05);
        const left = stem.getChannelData(0);
        // The stem is the render, frame for frame, in both channels (the export aligns it to the song length).
        expect(Array.from(left.subarray(0, expected.length))).toEqual(Array.from(expected));
        expect(Array.from(stem.getChannelData(1).subarray(0, expected.length))).toEqual(Array.from(expected));
    });
});

describe.each([44100, 48000])('with the real Open303-family engine at %i Hz', (sampleRate) => {
    beforeEach(() => {
        // The real renderer, in this thread: happy-dom's Worker never answers.
        vi.stubGlobal('Worker', undefined);
        render303.mockImplementation((actual, ...args) => actual.render303FreezeOffline(...args));
    });
    afterEach(() => vi.unstubAllGlobals());

    it('a stem is the grid render of the same pattern, on the exact timeline', async () => {
        setTimeline({ partB: grid() });
        const { report } = await renderStemFiles(input({}, { synthB: synth({ model303: 'stock-open303' }) }), { ...OPTIONS, sampleRate });
        expect(report.voices303).toEqual([expect.objectContaining({ route: '303-offline', renderedBy: 'stock-open303', degraded: false })]);
        const stem = audioBufferToWav.mock.calls[1][0] as AudioBuffer;
        const expected = renderOffline303Pattern('stock-open303', {
            tempo: 120, stepDurationSec: 0.125, exactStepTiming: true,
            params: { waveform: 0, cutoff: 0.35, resonance: 0.4, decay: 0.4, accent: 0.78, envMod: 0, volume: 0.9 },
            steps: grid().steps.map((_s, i) => ({ note: [36, 36, 39, 43][i % 4], velocity: 114 })),
        }, { sampleRate });
        expect(expected.length).toBe(Math.round(STEPS * 0.125 * sampleRate));
        expect(Math.max(...expected.map(Math.abs))).toBeGreaterThan(0.01);
        expect(Array.from(stem.getChannelData(0).subarray(0, expected.length))).toEqual(Array.from(expected));
        expect(Array.from(stem.getChannelData(1).subarray(0, expected.length))).toEqual(Array.from(expected));
    });

    it('rests, a slide and the DRIVE knob: the render of what the live voice gets, through the strip\'s drive send', async () => {
        const steps = grid((i) => (i === 5 ? { slide: true } : i === 9 ? { length: 2 } : {})).steps
            .map((s, i) => (i === 2 || i === 3 || i === 12 ? null : s));
        setTimeline({ partB: { steps } });
        const { report } = await renderStemFiles(input({}, { synthB: synth({ model303: 'stock-open303', drive: 0.3 }) }), { ...OPTIONS, sampleRate });
        expect(report.voices303).toEqual([expect.objectContaining({ route: '303-offline', renderedBy: 'stock-open303' })]);
        const stem = audioBufferToWav.mock.calls[1][0] as AudioBuffer;
        const expected = renderOffline303Pattern('stock-open303', {
            tempo: 120, stepDurationSec: 0.125, exactStepTiming: true,
            params: { waveform: 0, cutoff: 0.35, resonance: 0.4, decay: 0.4, accent: 0.78, envMod: 0, volume: 0.9 },
            steps: steps.map((s, i) => (s === null
                ? { note: 0, rest: true }
                : { note: [36, 36, 39, 43][i % 4], velocity: 114, ...(i === 5 ? { slide: true } : {}), ...(i === 9 ? { gate: 2 } : {}) })),
        }, { sampleRate });
        applyOpen303StripDrive(expected, [{ frame: 0, amount: 0.3 }]);
        // The rest steps are the tail of the note before them, not silence.
        const restStep = expected.subarray(Math.round(2 * 0.125 * sampleRate), Math.round(3 * 0.125 * sampleRate));
        expect(Math.max(...restStep.map(Math.abs))).toBeGreaterThan(0);
        expect(Array.from(stem.getChannelData(0).subarray(0, expected.length))).toEqual(Array.from(expected));
        expect(Array.from(stem.getChannelData(1).subarray(0, expected.length))).toEqual(Array.from(expected));
    });
});
