import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AISongData } from '../../importers/ai-song';

/**
 * AI song preview (#1233).
 *
 * The renderers and the offline compiler are mocked: what is under test is that
 * the preview goes through the *one* offline graph at the resolved rate, and
 * that everything it cannot render is reported rather than dropped.
 */

const renderSynthPattern = vi.fn();
const renderDrumPattern = vi.fn();

vi.mock('../patternRenderer', () => ({
    bass2ToSynthParams: (b: unknown) => b,
    renderSynthPattern: (...args: unknown[]): unknown => renderSynthPattern(...args),
    renderDrumPattern: (...args: unknown[]): unknown => renderDrumPattern(...args),
}));

const bounceBuffersThroughOfflineGraph = vi.fn();

vi.mock('../../audio/offline/compileOfflineGraph', () => ({
    bounceBuffersThroughOfflineGraph: (...args: unknown[]): unknown =>
        bounceBuffersThroughOfflineGraph(...args),
}));

import { renderAISongPreview, renderSongPreview, summarizePreviewSkips, AISongPreviewError } from '../aiSongPreview';
import { convertAISong } from '../../importers/ai-song';
import { OfflineMixer } from '../../audio/mixer/renderStrip';
import { NEUTRAL_MIXER, withStrip } from '../../audio/mixer/model';
import type { SavedSongData } from '../../types';

function fakeBuffer(length = 1024, sampleRate = 48000): AudioBuffer {
    return {
        length,
        numberOfChannels: 2,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: () => new Float32Array(length),
    } as unknown as AudioBuffer;
}

function song(overrides: Partial<AISongData['tracks']> = {}): AISongData {
    return {
        meta: {
            title: 'Test',
            author: 'tester',
            version: '1.0',
            createdAt: '2026-01-01T00:00:00.000Z',
            generator: 'test',
            prompt: 'a test song',
        },
        globals: { tempo: 120 },
        tracks: {
            // A plain oscillator: these tests are about the generic path. A 303
            // part (the importer's default) is the last test's.
            synthA: { notes: [{ step: 0, note: 'C4' }], params: { waveform: 'sawtooth' } },
            kick: Array.from({ length: 32 }, (_, i) => i % 8 === 0),
            ...overrides,
        },
    };
}

describe('renderAISongPreview', () => {
    beforeEach(() => {
        localStorage.clear();
        renderSynthPattern.mockReset().mockResolvedValue(fakeBuffer());
        renderDrumPattern.mockReset().mockResolvedValue(fakeBuffer());
        bounceBuffersThroughOfflineGraph.mockReset().mockImplementation(() =>
            Promise.resolve({
                buffer: fakeBuffer(),
                report: {
                    sampleRate: 48000,
                    sampleRatePref: 'native',
                    liveSampleRate: 48000,
                    patchId: 'classic-electribe',
                    patchName: 'Classic Electribe',
                    slots: [],
                    loudness: null,
                },
            }),
        );
    });

    it('renders the requested bars through the shared offline graph exactly once', async () => {
        const result = await renderAISongPreview(song(), {
            bars: 2,
            sampleRatePref: 'native',
            liveSampleRate: 48000,
        });

        expect(bounceBuffersThroughOfflineGraph).toHaveBeenCalledTimes(1);
        const options = bounceBuffersThroughOfflineGraph.mock.calls[0][0] as {
            sampleRate: number;
            durationSeconds: number;
        };
        expect(options.sampleRate).toBe(48000);
        // 2 bars of 16 steps at 120 BPM = 32 × 0.125 s.
        expect(options.durationSeconds).toBeCloseTo(4, 5);
        expect(result.bars).toBe(2);
        expect(result.sampleRate).toBe(48000);
    });

    it('renders every track at the rate the bounce runs at', async () => {
        await renderAISongPreview(song(), { sampleRatePref: 44100 });

        for (const call of [...renderSynthPattern.mock.calls, ...renderDrumPattern.mock.calls]) {
            const options = call[call.length - 1] as { sampleRate: number };
            expect(options.sampleRate).toBe(44100);
        }
    });

    it('leaves out a track the song has muted, and says so', async () => {
        const { song: converted } = convertAISong(song()) as { song: SavedSongData };
        const result = await renderSongPreview({ ...converted, mixer: withStrip(NEUTRAL_MIXER, 'kick', { mute: true }) });
        expect(renderDrumPattern).not.toHaveBeenCalled();
        expect(result.slots.find((slot) => slot.slot === 'kick')).toEqual({ slot: 'kick', status: 'silent', reason: 'muted' });
    });

    it('sends every track through the mixer of the song, not the live one', async () => {
        const apply = vi.spyOn(OfflineMixer.prototype, 'apply').mockImplementation((_track, buffer) => Promise.resolve(buffer));
        const bus = { nodeId: 'reverbPlate', buffer: fakeBuffer() };
        const busBuffers = vi.spyOn(OfflineMixer.prototype, 'busBuffers').mockReturnValue([bus]);
        try {
            await renderAISongPreview(song());
            expect(apply.mock.calls.map(([track]) => track)).toEqual(['partA', 'kick']);
            expect((bounceBuffersThroughOfflineGraph.mock.calls[0][0] as { busBuffers: unknown }).busBuffers).toEqual([bus]);
        } finally {
            apply.mockRestore();
            busBuffers.mockRestore();
        }
    });

    it('reports tracks with no notes as silent rather than rendering them', async () => {
        await renderAISongPreview(song());

        const silentSlots = renderSynthPattern.mock.calls.length;
        // Only synthA has notes; synthB and bass2 are silent.
        expect(silentSlots).toBe(1);
    });

    it('skips sampler banks loudly — TTS and samples do not exist before import', async () => {
        const result = await renderAISongPreview(
            song({
                sampler: [
                    { bankIndex: 0, steps: [{ step: 0, note: 'C4' }], ttsText: 'hello' },
                    { bankIndex: 1, steps: [], sampleUrl: 'https://example.com/kick.wav' },
                ],
            }),
        );

        expect(result.slots).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    slot: 'sampler-bank-1',
                    status: 'skipped',
                    reason: 'tts-not-rendered',
                }),
                expect.objectContaining({
                    slot: 'sampler-bank-2',
                    status: 'skipped',
                    reason: 'sample-not-loaded',
                }),
            ]),
        );
        expect(summarizePreviewSkips(result)).toContain('2 slots not rendered');
    });

    it('keeps the mix going when one track fails to render', async () => {
        renderSynthPattern.mockRejectedValueOnce(new Error('engine exploded'));

        const result = await renderAISongPreview(song());

        expect(result.slots).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    slot: 'synthA',
                    status: 'skipped',
                    reason: 'render-failed',
                    detail: 'engine exploded',
                }),
            ]),
        );
        expect(bounceBuffersThroughOfflineGraph).toHaveBeenCalledTimes(1);
    });

    it('surfaces unsupported WAM2 inserts from the graph report', async () => {
        bounceBuffersThroughOfflineGraph.mockImplementationOnce(() =>
            Promise.resolve({
                buffer: fakeBuffer(),
                report: {
                    sampleRate: 44100,
                    sampleRatePref: 44100,
                    liveSampleRate: null,
                    patchId: 'classic-electribe',
                    patchName: 'Classic Electribe',
                    slots: [
                        {
                            nodeId: 'wam2-slot-1',
                            packageId: 'community.reverb',
                            placement: 'masterInsert',
                            offline: 'unsupported',
                            status: 'bypassed',
                            reason: 'offline-unsupported',
                        },
                    ],
                    loudness: null,
                },
            }),
        );

        const result = await renderAISongPreview(song());
        expect(summarizePreviewSkips(result)).toContain('1 WAM2 insert unsupported offline');
    });

    it('voices a 303 part through its selected voice, as the stem export does (#1773)', async () => {
        vi.stubGlobal('Worker', undefined); // the 303 render runs in this thread
        // The stem buffer factory: a context whose createBuffer is all it needs.
        vi.stubGlobal('OfflineAudioContext', vi.fn().mockImplementation(function () {
            return {
                createBuffer: (_ch: number, length: number, sampleRate: number) => {
                    const data = [new Float32Array(length), new Float32Array(length)];
                    return { length, sampleRate, numberOfChannels: 2, getChannelData: (c: number) => data[c] };
                },
            };
        }));
        try {
            const result = await renderAISongPreview(
                song({ synthA: { notes: [{ step: 0, note: 'C2' }, { step: 4, note: 'C3', slide: true }], params: { waveform: '303-saw' } } }),
                { sampleRatePref: 44100 },
            );
            expect(renderSynthPattern).not.toHaveBeenCalled();
            expect(result.voices303).toEqual([expect.objectContaining({ track: 'partA', route: '303-offline' })]);
            expect(result.slots).toEqual(expect.arrayContaining([{ slot: 'synthA', status: 'rendered' }]));
            const { buffers } = bounceBuffersThroughOfflineGraph.mock.calls[0][0] as { buffers: AudioBuffer[] };
            expect(buffers.some((b) => b.sampleRate === 44100 && b.getChannelData(0).some((x) => x !== 0))).toBe(true);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('refuses to preview a song the importer cannot convert', async () => {
        const invalid = { meta: {}, globals: {}, tracks: {} } as unknown as AISongData;
        await expect(renderAISongPreview(invalid)).rejects.toBeInstanceOf(AISongPreviewError);
    });
});
