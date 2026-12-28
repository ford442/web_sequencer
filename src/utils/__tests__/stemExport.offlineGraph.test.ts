import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Sample-rate policy and master-bus routing in the stem export (#1233).
 *
 * Renderers, encoder and ZIP writer are mocked; what is under test is the rate
 * every stem is rendered at and whether the master stem went through the shared
 * offline patch-bay compiler.
 */

const renderSynthPattern = vi.fn();
const renderDrumPattern = vi.fn();
const renderSamplerBankPattern = vi.fn();

vi.mock('../patternRenderer', () => ({
    bass2ToSynthParams: (b: unknown) => b,
    renderSynthPattern: (...args: unknown[]): unknown => renderSynthPattern(...args),
    renderDrumPattern: (...args: unknown[]): unknown => renderDrumPattern(...args),
    renderSamplerBankPattern: (...args: unknown[]): unknown => renderSamplerBankPattern(...args),
}));

vi.mock('../audioExport', () => ({
    audioBufferToWav: vi.fn(() =>
        Promise.resolve({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) }),
    ),
}));

const zipEntries = vi.fn();
vi.mock('../zipStore', () => ({
    createZipBlob: vi.fn((entries: { path: string; data: Uint8Array }[]) => {
        zipEntries(entries);
        return entries;
    }),
}));

vi.mock('../../audio/loudness', () => ({
    analyzeLoudness: vi.fn(() => ({ integrated: -14 })),
    normalizeToTarget: vi.fn(() => ({ integrated: -14 })),
    DEFAULT_LIMITER_SETTINGS: { ceilingDbtp: -1 },
}));

const bounceBuffersThroughOfflineGraph = vi.fn();
vi.mock('../../audio/offline/compileOfflineGraph', () => ({
    bounceBuffersThroughOfflineGraph: (...args: unknown[]): unknown =>
        bounceBuffersThroughOfflineGraph(...args),
}));

const downloadBlob = vi.fn();
vi.mock('../stemExportBuffers', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../stemExportBuffers')>()),
    downloadBlob: (...args: unknown[]): unknown => downloadBlob(...args),
}));

const timelineSampler = vi.hoisted(() => ({ sequences: null as null | { steps: unknown[] }[] }));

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
            partA: { steps: [] },
            partB: { steps: [] },
            bass2: { steps: [] },
            kick: { steps: [] },
            snare: { steps: [] },
            closedHat: { steps: [] },
            openHat: { steps: [] },
            sampler: timelineSampler.sequences ?? Array.from({ length: 8 }, () => ({ steps: [] })),
        },
    }),
    timelineDurationSeconds: () => 1,
}));

import {
    exportStemsDownload,
    exportStemsToZip,
    masterNeedsAnnouncement,
    type StemExportInput,
    type StemExportReport,
} from '../stemExport';
import { audioBufferToWav } from '../audioExport';
import { LIMITER_STORAGE_KEY } from '../../audio/loudness/settings';
import { analyzeLoudness } from '../../audio/loudness/offline';
import { OfflineVocalUnsupportedError } from '../../audio/offline/vocal/offlineVocalHost';
import { SAMPLE_RATE_STORAGE_KEY, recordLiveSampleRate } from '../audioContextPolicy';

function fakeBuffer(length: number, sampleRate: number): AudioBuffer {
    const data = [new Float32Array(length), new Float32Array(length)];
    return {
        length,
        numberOfChannels: 2,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: (ch: number) => data[ch],
    } as unknown as AudioBuffer;
}

/**
 * A tone at fs/4 (45° phase: every sample is 0.707·amp, the inter-sample peak
 * is `amp`), the same on both sides unless `right` reshapes the right one.
 */
function hotBuffer(
    length: number,
    sampleRate: number,
    amp: number,
    right: (left: number, i: number) => number = (v) => v,
): AudioBuffer {
    const buffer = fakeBuffer(length, sampleRate);
    const left = buffer.getChannelData(0);
    const rightData = buffer.getChannelData(1);
    for (let i = 0; i < length; i += 1) {
        left[i] = amp * Math.sin((Math.PI / 2) * i + Math.PI / 4);
        rightData[i] = right(left[i], i);
    }
    return buffer;
}

/** The buffer handed to the WAV encoder for the master stem (always the last stem). */
function encodedMaster(): AudioBuffer {
    return vi.mocked(audioBufferToWav).mock.calls.at(-1)![0];
}

const originalOfflineAudioContext = globalThis.OfflineAudioContext;

function stubOfflineAudioContext(): void {
    // Constructed with `new`, so the implementation must be a function
    // expression: Vitest >= 4 invokes it via Reflect.construct.
    globalThis.OfflineAudioContext = vi.fn().mockImplementation(
        function (channels: number, length: number, sampleRate: number) { return {
            createBuffer: (_ch: number, len: number, rate: number) => fakeBuffer(len, rate),
            length,
            sampleRate,
            numberOfChannels: channels,
        }; },
    ) as unknown as typeof OfflineAudioContext;
}

function makeInput(): StemExportInput {
    return {
        isTrackAudible: () => true,
        songStructure: [],
        trackStorage: {} as StemExportInput['trackStorage'],
        currentPattern: {} as StemExportInput['currentPattern'],
        tempo: 120,
        params: {
            synthA: {}, synthB: {}, bass2: {}, kick: {}, snare: {},
            closedHat: {}, openHat: {}, sampler: Array.from({ length: 8 }, () => ({})),
        } as unknown as StemExportInput['params'],
    };
}

/** sampleName of every bank the dry renderer was asked for. */
function dryRenderedBanks(): string[] {
    return renderSamplerBankPattern.mock.calls.map((call: unknown[]) => (call[2] as { sampleName?: string } | undefined)?.sampleName ?? '');
}

/** metadata.json as the ZIP writer received it. */
function writtenMetadata(): Record<string, unknown> {
    const entries = zipEntries.mock.calls.at(-1)?.[0] as { path: string; data: Uint8Array }[];
    const meta = entries.find((entry) => entry.path === 'metadata.json');
    return JSON.parse(new TextDecoder().decode(meta!.data)) as Record<string, unknown>;
}

describe('exportStemsToZip sample rate + master routing', () => {
    beforeEach(() => {
        localStorage.clear();
        stubOfflineAudioContext();
        zipEntries.mockClear();
        renderSynthPattern.mockReset().mockImplementation(
            (_params: unknown, options: { sampleRate: number }) =>
                Promise.resolve(fakeBuffer(options.sampleRate, options.sampleRate)),
        );
        renderDrumPattern.mockReset().mockImplementation(
            (_type: unknown, _params: unknown, options: { sampleRate: number }) =>
                Promise.resolve(fakeBuffer(options.sampleRate, options.sampleRate)),
        );
        renderSamplerBankPattern.mockReset().mockImplementation(
            (
                _seq: unknown,
                _buf: unknown,
                _params: unknown,
                _tempo: number,
                sampleRate: number,
            ) => Promise.resolve(fakeBuffer(sampleRate, sampleRate)),
        );
        bounceBuffersThroughOfflineGraph.mockReset().mockImplementation(
            (options: { durationSeconds: number; sampleRate: number }) =>
                Promise.resolve({
                    buffer: fakeBuffer(
                        Math.ceil(options.durationSeconds * options.sampleRate),
                        options.sampleRate,
                    ),
                    report: {
                        sampleRate: options.sampleRate,
                        sampleRatePref: 'native',
                        liveSampleRate: options.sampleRate,
                        patchId: 'classic-electribe',
                        patchName: 'Classic Electribe',
                        slots: [],
                        loudness: null,
                    },
                }),
        );
    });

    afterEach(() => {
        globalThis.OfflineAudioContext = originalOfflineAudioContext;
        timelineSampler.sequences = null;
    });

    it('renders at the live rate when the policy says native', async () => {
        await exportStemsToZip(makeInput(), {
            sampleRatePref: 'native',
            liveSampleRate: 48000,
        });

        const options = renderSynthPattern.mock.calls[0][1] as { sampleRate: number };
        expect(options.sampleRate).toBe(48000);
        expect(writtenMetadata().sampleRate).toBe(48000);
    });

    it('resolves a stored native policy to the last live context rate, not 44100', async () => {
        localStorage.setItem(SAMPLE_RATE_STORAGE_KEY, 'native');
        recordLiveSampleRate(96000);
        try {
            await exportStemsToZip(makeInput());
        } finally {
            recordLiveSampleRate(null);
        }

        const options = renderSynthPattern.mock.calls[0][1] as { sampleRate: number };
        expect(options.sampleRate).toBe(96000);
        expect(writtenMetadata().sampleRate).toBe(96000);
    });

    it('falls back to the stored policy when the caller passes none', async () => {
        localStorage.setItem(SAMPLE_RATE_STORAGE_KEY, '48000');
        await exportStemsToZip(makeInput());

        expect(writtenMetadata().sampleRate).toBe(48000);
    });

    it('lets an explicit rate override the policy', async () => {
        await exportStemsToZip(makeInput(), {
            sampleRate: 44100,
            sampleRatePref: 'native',
            liveSampleRate: 48000,
        });

        expect(writtenMetadata().sampleRate).toBe(44100);
    });

    it('bounces the master through the live patch by default — dry is opt-in', async () => {
        await exportStemsToZip(makeInput(), { sampleRate: 44100 });

        expect(bounceBuffersThroughOfflineGraph).toHaveBeenCalledTimes(1);
        expect(writtenMetadata().routing).toBe('live-patch');
    });

    it('keeps the unlimited dry-exclusive master available when asked — no offline graph built', async () => {
        await exportStemsToZip(makeInput(), { sampleRate: 44100, masterChain: 'dry-exclusive' });

        expect(bounceBuffersThroughOfflineGraph).not.toHaveBeenCalled();
        const metadata = writtenMetadata();
        expect(metadata.routing).toBe('dry-exclusive');
        expect(metadata.offlineGraph).toBeNull();
    });

    it('bounces the master through the live patch when asked', async () => {
        const onReport = vi.fn();
        await exportStemsToZip(makeInput(), {
            sampleRate: 44100,
            masterChain: 'live-patch',
            onReport,
        });

        expect(bounceBuffersThroughOfflineGraph).toHaveBeenCalledTimes(1);
        const options = bounceBuffersThroughOfflineGraph.mock.calls[0][0] as {
            sampleRate: number;
            buffers: AudioBuffer[];
        };
        expect(options.sampleRate).toBe(44100);
        expect(options.buffers).toHaveLength(1);

        const metadata = writtenMetadata();
        expect(metadata.routing).toBe('live-patch');
        expect(metadata.offlineGraph).toMatchObject({ patchId: 'classic-electribe' });

        // The UI is told what the bounce did rather than having to open the ZIP.
        expect(onReport).toHaveBeenCalledWith(
            expect.objectContaining({ routing: 'live-patch', sampleRate: 44100 }),
        );
    });

    it('falls back to the dry sum — and says so — when the patch bounce fails', async () => {
        bounceBuffersThroughOfflineGraph.mockRejectedValueOnce(new Error('no OfflineAudioContext'));

        await exportStemsToZip(makeInput(), {
            sampleRate: 44100,
            masterChain: 'live-patch',
        });

        const metadata = writtenMetadata();
        expect(metadata.routing).toBe('dry-exclusive-fallback');
        expect(String(metadata.routingNote)).toContain('no OfflineAudioContext');
    });

    it('renders a stretch bank through the offline Rubber Band host at the export rate (#1273)', async () => {
        const alignment = { phonemes: [], sampleRate: 48000, duration: 1, text: 'ah' };
        timelineSampler.sequences = Array.from({ length: 8 }, (_, bank) => ({
            steps: bank === 1 ? [{ note: 'C4', velocity: 1 }] : [],
        }));
        const input = makeInput();
        input.params.sampler[1] = { sampleName: 'bank_1', mode: 'stretch', vocalChorus: 0.4 } as never;
        input.sampleBuffers = [null, fakeBuffer(100, 48000)];
        input.harmonizerActive = true;
        const render = vi.fn((req: { sampleRate?: number }) => Promise.resolve(fakeBuffer(44100, req.sampleRate ?? 0)));
        input.vocal = { alignments: [null, alignment], vowelLibrary: null, render };
        const onReport = vi.fn();

        await exportStemsToZip(input, { sampleRate: 44100, onReport });

        expect(render).toHaveBeenCalledTimes(1);
        expect(render.mock.calls[0][0]).toMatchObject({ sampleRate: 44100, alignment, tempo: 120 });
        expect(dryRenderedBanks()).not.toContain('bank_1');
        expect(writtenMetadata().stems).toContain('sampler-bank-2');
        // Rubber Band, vocal FX and phoneme edits are in the bounce; HARM is still live-only.
        const expected = [{ bank: 1, sampleName: 'bank_1', gaps: ['harmonizer'] }];
        expect(writtenMetadata().vocalOffline).toEqual(expected);
        expect(onReport).toHaveBeenCalledWith(expect.objectContaining({ vocalOffline: expected }));
    });

    it('says which parameter locks the vocal host did not play', async () => {
        timelineSampler.sequences = Array.from({ length: 8 }, (_, bank) => ({
            steps: bank === 1 ? [{ note: 'C4', velocity: 1 }] : [],
            ...(bank === 1 ? { locks: { filterCutoff: { values: [0.5] } } } : {}),
        }));
        const input = makeInput();
        input.params.sampler[1] = { sampleName: 'bank_1', mode: 'stretch', vocalChorus: 0.4 } as never;
        input.sampleBuffers = [null, fakeBuffer(100, 48000)];
        input.vocal = { alignments: [], vowelLibrary: null, render: () => Promise.resolve(fakeBuffer(44100, 44100)) };

        await exportStemsToZip(input, { sampleRate: 44100 });

        expect((writtenMetadata().automation as { notRendered: unknown[] }).notRendered).toEqual(expect.arrayContaining([
            { lane: 'sampler.filterCutoff', reason: expect.stringMatching(/^bank 2 .*parameter locks are not played/) as unknown },
        ]));
    });

    it('leaves out a stretch bank the host cannot load instead of shipping it dry', async () => {
        timelineSampler.sequences = Array.from({ length: 8 }, (_, bank) => ({
            steps: bank === 1 ? [{ note: 'C4', velocity: 1, phonemes: [{ id: 'a', symbol: 'AA', start: 0, end: 1, pitchBend: 0, elasticity: 1.3 }] }] : [],
        }));
        const input = makeInput();
        input.params.sampler[1] = { sampleName: 'bank_1', mode: 'stretch', vocalChorus: 0.4 } as never;
        input.sampleBuffers = [null, fakeBuffer(100, 44100)];
        input.vocal = {
            vowelLibrary: null,
            render: () => Promise.reject(new OfflineVocalUnsupportedError('rubberband.wasm unavailable: HTTP 404')),
        };

        await exportStemsToZip(input, { sampleRate: 44100 });

        const metadata = writtenMetadata();
        expect(metadata.stems).not.toContain('sampler-bank-2');
        expect(dryRenderedBanks()).not.toContain('bank_1');
        expect(metadata.vocalOffline).toEqual([{
            bank: 1,
            sampleName: 'bank_1',
            gaps: ['rubber-band', 'vocal-fx', 'phoneme-edits'],
            unsupportedReason: 'rubberband.wasm unavailable: HTTP 404',
        }]);
    });

    it('reports no vocal gaps when the sampler is muted', async () => {
        timelineSampler.sequences = Array.from({ length: 8 }, () => ({ steps: [{ note: 'C4', velocity: 1 }] }));
        const input = makeInput();
        input.params.sampler = Array.from({ length: 8 }, () => ({ mode: 'stretch' })) as never;
        input.isTrackAudible = (track) => track !== 'sampler';

        await exportStemsToZip(input, { sampleRate: 44100 });
        expect(writtenMetadata().vocalOffline).toEqual([]);
    });
});

describe('master stem ceiling, fallback announcement and channel label', () => {
    const CEILING_LINEAR = 10 ** (-1 / 20);

    beforeEach(() => {
        localStorage.clear();
        stubOfflineAudioContext();
        zipEntries.mockClear();
        downloadBlob.mockClear();
        vi.mocked(audioBufferToWav).mockClear();
        // Three synths at 0.9 each: the dry sum peaks at 2.7 (+8.6 dBFS).
        renderSynthPattern.mockReset().mockImplementation(
            (_params: unknown, options: { sampleRate: number }) =>
                Promise.resolve(hotBuffer(options.sampleRate, options.sampleRate, 0.9)),
        );
        renderDrumPattern.mockReset().mockImplementation(
            (_type: unknown, _params: unknown, options: { sampleRate: number }) =>
                Promise.resolve(fakeBuffer(options.sampleRate, options.sampleRate)),
        );
        renderSamplerBankPattern.mockReset().mockImplementation(
            (_s: unknown, _b: unknown, _p: unknown, _t: number, sampleRate: number) =>
                Promise.resolve(fakeBuffer(sampleRate, sampleRate)),
        );
        bounceBuffersThroughOfflineGraph.mockReset();
    });

    afterEach(() => {
        globalThis.OfflineAudioContext = originalOfflineAudioContext;
    });

    const bounceReturning = (make: (length: number, rate: number) => AudioBuffer) =>
        bounceBuffersThroughOfflineGraph.mockImplementation(
            (options: { durationSeconds: number; sampleRate: number }) =>
                Promise.resolve({
                    buffer: make(Math.ceil(options.durationSeconds * options.sampleRate), options.sampleRate),
                    report: {
                        sampleRate: options.sampleRate, sampleRatePref: 'native', liveSampleRate: null,
                        patchId: 'classic-electribe', patchName: 'Classic Electribe', slots: [], loudness: null,
                    },
                }),
        );

    it('holds a hot live-patch bounce at or under −1 dBTP and encodes the post-limiter samples', async () => {
        // The graph handed back an unlimited sum (its limiter was bypassed).
        bounceReturning((length, rate) => hotBuffer(length, rate, 2.7));
        const onReport = vi.fn();

        await exportStemsToZip(makeInput(), { sampleRate: 44100, onReport });

        const report = onReport.mock.calls[0][0] as StemExportReport;
        expect(report.routing).toBe('live-patch');
        expect(report.master.incoming.truePeakDbtp).toBeGreaterThan(8);
        expect(report.master.encoded.truePeakDbtp).toBeLessThanOrEqual(-1 + 0.005);
        expect(report.master.encoded.clippedSamples).toBe(0);
        expect(masterNeedsAnnouncement(report)).toBe(false);

        // What reached the WAV encoder is that buffer, measured independently at 16×.
        const wav = encodedMaster();
        expect(Math.max(...wav.getChannelData(0).map(Math.abs))).toBeLessThanOrEqual(CEILING_LINEAR);
        expect(analyzeLoudness([wav.getChannelData(0)], 44100, 16).truePeak).toBeLessThanOrEqual(-0.95);
        expect(writtenMetadata().master).toMatchObject({ ceilingDbtp: -1 });
        expect(String(writtenMetadata().routingNote)).toContain('Held to −1.0 dBTP');
    });

    it('asks the graph for a limiter even when the live limiter is bypassed or monitor-only', async () => {
        localStorage.setItem(
            LIMITER_STORAGE_KEY,
            JSON.stringify({ enabled: false, monitorOnly: true, ceilingDbtp: -0.1 }),
        );
        bounceReturning((length, rate) => hotBuffer(length, rate, 0.5));

        await exportStemsToZip(makeInput(), { sampleRate: 44100 });

        const options = bounceBuffersThroughOfflineGraph.mock.calls[0][0] as {
            loudness: { settings: { enabled: boolean; monitorOnly: boolean; ceilingDbtp: number } };
        };
        expect(options.loudness.settings).toMatchObject({ enabled: true, monitorOnly: false, ceilingDbtp: -1 });
    });

    it('limits the dry fallback too, and reports the measured true peaks', async () => {
        bounceBuffersThroughOfflineGraph.mockRejectedValue(new Error('no OfflineAudioContext'));
        const onReport = vi.fn();

        await exportStemsToZip(makeInput(), { sampleRate: 44100, onReport });

        const report = onReport.mock.calls[0][0] as StemExportReport;
        expect(report.routing).toBe('dry-exclusive-fallback');
        expect(masterNeedsAnnouncement(report)).toBe(true);
        // The dry sum of three 0.9 tones: +8.6 dBTP before, −1 after.
        expect(report.master.incoming.truePeakDbtp).toBeCloseTo(8.6, 0);
        expect(report.master.incoming.clippedSamples).toBeGreaterThan(0);
        expect(report.master.encoded.truePeakDbtp).toBeLessThanOrEqual(-1 + 0.005);
        expect(report.routingNote).toContain('no OfflineAudioContext');
        expect(report.routingNote).toMatch(/dry sum measured \+8\.[5-7] dBTP/);
        expect(Math.max(...encodedMaster().getChannelData(0).map(Math.abs))).toBeLessThanOrEqual(CEILING_LINEAR);
    });

    it('leaves an explicit dry-exclusive master unlimited and says how far over it is', async () => {
        const onReport = vi.fn();

        await exportStemsToZip(makeInput(), { sampleRate: 44100, masterChain: 'dry-exclusive', onReport });

        const report = onReport.mock.calls[0][0] as StemExportReport;
        expect(bounceBuffersThroughOfflineGraph).not.toHaveBeenCalled();
        expect(report.master).toMatchObject({ ceilingDbtp: null, ceilingAction: 'unlimited' });
        expect(report.master.encoded.truePeakDbtp).toBeGreaterThan(8);
        // Samples sit at 0.707 of the 2.7 true peak: far past full scale, so the encoder clips them.
        expect(Math.max(...encodedMaster().getChannelData(0).map(Math.abs))).toBeGreaterThan(1.5);
        // A deliberate choice does not interrupt the download.
        expect(masterNeedsAnnouncement(report)).toBe(false);
    });

    it('writes a dual-mono master as one channel, including a one-LSB left/right difference', async () => {
        renderSynthPattern.mockImplementation((_params: unknown, options: { sampleRate: number }) =>
            Promise.resolve(
                hotBuffer(options.sampleRate, options.sampleRate, 0.1, (v, i) => v + (i % 2 ? 1 / 32768 : 0)),
            ),
        );
        bounceReturning((length, rate) => hotBuffer(length, rate, 0.3, (v, i) => v + (i % 2 ? 1 / 32768 : 0)));
        const onReport = vi.fn();

        await exportStemsToZip(makeInput(), { sampleRate: 44100, bitDepth: 16, onReport });

        const report = onReport.mock.calls[0][0] as StemExportReport;
        expect(report.master).toMatchObject({ channels: 1, dualMono: true });
        expect(writtenMetadata().stemChannels).toMatchObject({ master: 1 });
    });

    it('keeps a master that is genuinely stereo as two channels', async () => {
        bounceReturning((length, rate) => hotBuffer(length, rate, 0.3, (v) => v * 0.5));
        const onReport = vi.fn();

        await exportStemsToZip(makeInput(), { sampleRate: 44100, onReport });

        const report = onReport.mock.calls[0][0] as StemExportReport;
        expect(report.master).toMatchObject({ channels: 2, dualMono: false });
        expect(writtenMetadata().stemChannels).toMatchObject({ master: 2 });
    });

    it('announces the fallback before download and does not download when declined', async () => {
        bounceBuffersThroughOfflineGraph.mockRejectedValue(new Error('worklet failed to load'));
        const beforeDownload = vi.fn(() => false);

        await expect(
            exportStemsDownload(makeInput(), { sampleRate: 44100, beforeDownload }),
        ).rejects.toMatchObject({ name: 'AbortError' });

        expect(beforeDownload).toHaveBeenCalledTimes(1);
        const announced = (beforeDownload.mock.calls[0] as unknown as [StemExportReport])[0];
        expect(announced.routing).toBe('dry-exclusive-fallback');
        expect(announced.master.incoming.truePeakDbtp).toBeGreaterThan(8);
        expect(downloadBlob).not.toHaveBeenCalled();
    });

    it('downloads once the user accepts the announced fallback', async () => {
        bounceBuffersThroughOfflineGraph.mockRejectedValue(new Error('worklet failed to load'));

        await exportStemsDownload(makeInput(), { sampleRate: 44100, beforeDownload: () => Promise.resolve(true) });

        expect(downloadBlob).toHaveBeenCalledTimes(1);
    });
});
