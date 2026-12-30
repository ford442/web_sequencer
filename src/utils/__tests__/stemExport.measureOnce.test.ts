import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A mastered bounce measures each distinct set of samples at most once (#1849),
 * and carrying a reading along changes neither the audio nor any figure.
 *
 * The renderers and the graph bounce are mocked; the loudness stage, the guard,
 * the normaliser and every measurement are the real ones, over the committed
 * 303 renders.
 */

/** One entry per full pass of the meter: a fingerprint of the samples it read. */
const passes = vi.hoisted(() => [] as { hash: number; frames: number }[]);

vi.mock('../../audio/loudness/loudnessMeter', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../audio/loudness/loudnessMeter')>();
    class FingerprintingMeter extends actual.LoudnessMeter {
        private readonly pass = { hash: 2166136261, frames: 0 };

        constructor(options: ConstructorParameters<typeof actual.LoudnessMeter>[0]) {
            super(options);
            passes.push(this.pass);
        }

        override process(channels: readonly Float32Array[], frames: number): void {
            for (const channel of channels) {
                const bits = new Uint32Array(channel.slice(0, frames).buffer);
                for (const word of bits) this.pass.hash = Math.imul(this.pass.hash ^ word, 16777619);
            }
            this.pass.frames += frames;
            super.process(channels, frames);
        }
    }
    return { ...actual, LoudnessMeter: FingerprintingMeter };
});

const partA = vi.hoisted(() => ({ make: null as null | ((length: number, rate: number) => AudioBuffer) }));
vi.mock('../patternRenderer', () => ({
    bass2ToSynthParams: (b: unknown) => b,
    renderSynthPattern: (_params: unknown, options: { sampleRate: number }) =>
        Promise.resolve(partA.make!(options.sampleRate, options.sampleRate)),
    renderDrumPattern: () => Promise.reject(new Error('muted')),
    renderSamplerBankPattern: () => Promise.reject(new Error('muted')),
}));

const encoded = vi.hoisted(() => [] as AudioBuffer[]);
vi.mock('../audioExport', () => ({
    audioBufferToWav: (buffer: AudioBuffer) => {
        encoded.push(buffer);
        return Promise.resolve({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
    },
}));

const bounce = vi.hoisted(() => vi.fn());
vi.mock('../../audio/offline/compileOfflineGraph', () => ({
    bounceBuffersThroughOfflineGraph: (options: unknown): unknown => bounce(options),
}));

// The happy-dom Worker stub never answers; use the in-thread bus (#1341).
vi.mock('../../audio/offline/mixBus/mixBus', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../audio/offline/mixBus/mixBus')>();
    return { ...actual, createMixBus: () => Promise.resolve(actual.createJsMixBus()) };
});

vi.mock('../songTimeline', () => ({
    resolveSongTimeline: () => ({
        totalSteps: 32,
        measureCount: 1,
        sequences: {
            ...Object.fromEntries(
                ['partA', 'partB', 'bass2', 'kick', 'snare', 'closedHat', 'openHat'].map((t) => [t, { steps: [] }]),
            ),
            sampler: Array.from({ length: 8 }, () => ({ steps: [] })),
        },
    }),
    timelineDurationSeconds: () => 1,
}));

import { acidMix } from '@/test/helpers/acidMix';
import {
    analyzeLoudness,
    applyMasterLoudnessOffline,
    normalizeToTarget,
    type LoudnessReport,
} from '../../audio/loudness/offline';
import type { LimiterSettings } from '../../audio/loudness/types';
import { renderStemFiles, type StemExportInput, type StemExportOptions } from '../stemExport';
import { enforceMasterCeiling, measureMasterPeak, resolveExportLimiter, sumToMono } from '../stemMasterGuard';

const RATE = 44100;
const originalOfflineAudioContext = globalThis.OfflineAudioContext;

function bufferOf(channels: Float32Array[], sampleRate = RATE): AudioBuffer {
    return {
        length: channels[0].length,
        numberOfChannels: channels.length,
        sampleRate,
        duration: channels[0].length / sampleRate,
        getChannelData: (ch: number) => channels[ch],
    } as unknown as AudioBuffer;
}

const channelsOf = (buffer: AudioBuffer) =>
    Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch));

const input = {
    isTrackAudible: (track: string) => track === 'partA',
    songStructure: [],
    trackStorage: {},
    currentPattern: {},
    tempo: 120,
    params: {
        synthA: {}, synthB: {}, bass2: {}, kick: {}, snare: {},
        closedHat: {}, openHat: {}, sampler: Array.from({ length: 8 }, () => ({})),
    },
} as unknown as StemExportInput;

/** The mix as the graph delivers it: a stereo spread unless `mono`. */
function mixAt(level: number, mono = false): Float32Array[] {
    const left = acidMix(level);
    const right = mono ? left.slice() : left.map((x, i) => 0.8 * x + 0.2 * left[(i + 777) % left.length]);
    return [left, right];
}

/** The graph's bounce: its loudness stage runs for real over `mix`. */
function bounceOf(mix: Float32Array[], stage: (settings: LimiterSettings) => LimiterSettings | null = (s) => s): void {
    bounce.mockImplementation((options: { loudness: { settings: LimiterSettings } }) => {
        const channels = mix.map((c) => c.slice());
        const settings = stage(options.loudness.settings);
        const loudness = settings && applyMasterLoudnessOffline(channels, RATE, settings);
        return Promise.resolve({ buffer: bufferOf(channels), report: { slots: [], masterPcf: 'off', loudness } });
    });
}

async function exportMaster(options: StemExportOptions = {}) {
    const { entries, report } = await renderStemFiles(input, { sampleRate: RATE, ...options });
    const metadata = JSON.parse(new TextDecoder().decode(entries.at(-1)!.data)) as { loudness: LoudnessReport };
    return { master: channelsOf(encoded.at(-1)!), report: report.master, loudness: metadata.loudness };
}

/** `-Infinity` and friends as `metadata.json` stores them. */
const asJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

function expectEachSetMeasuredOnce(count: number): void {
    const seen = passes.map((p) => `${p.hash}:${p.frames}`);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(count);
}

describe('a mastered bounce measures each set of samples once', () => {
    beforeEach(() => {
        localStorage.clear();
        passes.length = 0;
        encoded.length = 0;
        bounce.mockReset();
        partA.make = (length, rate) => bufferOf([new Float32Array(length), new Float32Array(length)], rate);
        globalThis.OfflineAudioContext = vi.fn().mockImplementation(function (
            channels: number,
            length: number,
            sampleRate: number,
        ) {
            return {
                createBuffer: (count: number, len: number, rate: number) =>
                    bufferOf(Array.from({ length: count }, () => new Float32Array(len)), rate),
                length,
                sampleRate,
                numberOfChannels: channels,
            };
        }) as unknown as typeof OfflineAudioContext;
    });

    afterEach(() => {
        globalThis.OfflineAudioContext = originalOfflineAudioContext;
    });

    it.each([
        ['under the ceiling', 0.5],
        ['over the ceiling', 1.8],
        ['far over the ceiling', 6],
    ])('live-patch bounce, mix %s: the mix, then the limited master', async (_name, level) => {
        bounceOf(mixAt(level));
        const { master, report, loudness } = await exportMaster();
        const count = passes.length;

        // The same stages with nothing carried from one to the next.
        const expected = mixAt(level);
        const limiter = resolveExportLimiter();
        applyMasterLoudnessOffline(expected, RATE, limiter);
        const incoming = measureMasterPeak(expected, RATE);
        const { action } = enforceMasterCeiling(expected, RATE, { limiter, alreadyLimited: true });

        expect(master).toEqual(expected);
        expect(report).toMatchObject({ ceilingAction: action, incoming, encoded: measureMasterPeak(expected, RATE) });
        expect(loudness).toEqual(asJson(analyzeLoudness(expected, RATE, 8)));

        passes.length = count;
        expectEachSetMeasuredOnce(action === 'held' ? 2 : 3);
    });

    it('a bounce the graph did not limit: the guard reads the mix and what its limiter left', async () => {
        bounceOf(mixAt(1.8), () => null);
        const { report } = await exportMaster();
        expect(report.ceilingAction).toBe('limited');
        expectEachSetMeasuredOnce(2);
    });

    it('a normalised master: the mix, the limited master, the normalised one', async () => {
        bounceOf(mixAt(1.8));
        const { master, report, loudness } = await exportMaster({ loudness: { normalizeTo: -20 } });
        const count = passes.length;

        const expected = mixAt(1.8);
        const limiter = resolveExportLimiter();
        applyMasterLoudnessOffline(expected, RATE, limiter);
        enforceMasterCeiling(expected, RATE, { limiter, alreadyLimited: true });
        const result = normalizeToTarget(expected, RATE, -20, { ceilingDbtp: limiter.ceilingDbtp }, { truePeakFactor: 8 });

        expect(master).toEqual(expected);
        expect(loudness).toEqual(asJson(result));
        expect(report.encoded).toEqual(measureMasterPeak(expected, RATE));

        passes.length = count;
        expectEachSetMeasuredOnce(3);
    });

    it('a dual-mono master: the mono file is a new encoding, so it is read once more', async () => {
        bounceOf(mixAt(0.5, true));
        const { master, report } = await exportMaster();
        const count = passes.length;

        const expected = mixAt(0.5, true);
        applyMasterLoudnessOffline(expected, RATE, resolveExportLimiter());
        expect(master).toEqual([sumToMono(expected)]);
        expect(report.encoded).toEqual(measureMasterPeak(master, RATE));

        passes.length = count;
        expectEachSetMeasuredOnce(3);
    });

    it('measures again when the bounce was cut to the song length', async () => {
        const long = mixAt(0.5).map((c) => {
            const longer = new Float32Array(c.length + 4410).fill(0.7);
            longer.set(c);
            return longer;
        });
        bounceOf(long);
        const { master, report } = await exportMaster();
        expectEachSetMeasuredOnce(3);
        expect(master[0]).toHaveLength(RATE);
        expect(report.encoded).toEqual(measureMasterPeak(master, RATE));
    });

    it('does not take over a reading made at another true-peak factor', async () => {
        bounceOf(mixAt(0.5), (settings) => ({ ...settings, detectOversample: 4 }));
        const { master, report } = await exportMaster();
        expect(report.encoded).toEqual(measureMasterPeak(master, RATE));
    });

    it('a dry fallback and an explicit dry master', async () => {
        partA.make = (_length, rate) => bufferOf(mixAt(1.8), rate);
        bounce.mockRejectedValue(new Error('no graph'));
        const fallback = await exportMaster();
        expect(fallback.report).toMatchObject({ ceilingAction: 'limited' });
        expect(fallback.report.encoded).toEqual(measureMasterPeak(fallback.master, RATE));
        passes.pop();
        expectEachSetMeasuredOnce(2);

        passes.length = 0;
        const dry = await exportMaster({ masterChain: 'dry-exclusive' });
        expect(dry.report).toMatchObject({ ceilingAction: 'unlimited', ceilingDbtp: null });
        expectEachSetMeasuredOnce(1);
    });
});
