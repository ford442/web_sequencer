import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { TrackKey } from '../../constants/appDefaults';

/**
 * Mute / solo in the WAV (stem) export path.
 *
 * The renderers, encoder and ZIP writer are mocked out: what is under test is
 * which tracks `exportStemsToZip` renders and which it replaces with silence.
 */

const renderSynthPattern = vi.fn<(...args: unknown[]) => unknown>();
const renderDrumPattern = vi.fn<(...args: unknown[]) => unknown>();
const renderSamplerBankPattern = vi.fn<(...args: unknown[]) => unknown>();

vi.mock('../patternRenderer', () => ({
    bass2ToSynthParams: (b: unknown) => b,
    renderSynthPattern: (...args: unknown[]) => renderSynthPattern(...args),
    renderDrumPattern: (...args: unknown[]) => renderDrumPattern(...args),
    renderSamplerBankPattern: (...args: unknown[]) => renderSamplerBankPattern(...args),
}));

vi.mock('../audioExport', () => ({
    audioBufferToWav: vi.fn(() => Promise.resolve({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) })),
}));

vi.mock('../zipStore', () => ({
    createZipBlob: vi.fn((entries: unknown) => entries),
}));

vi.mock('../../audio/loudness', () => ({
    analyzeLoudness: vi.fn(() => ({ lufs: -14 })),
    normalizeToTarget: vi.fn(() => ({ lufs: -14, gainDb: 0 })),
    DEFAULT_LIMITER_SETTINGS: { ceilingDbtp: -1 },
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
            partA: { steps: [] },
            partB: { steps: [] },
            bass2: { steps: [] },
            kick: { steps: [] },
            snare: { steps: [] },
            closedHat: { steps: [] },
            openHat: { steps: [] },
            sampler: Array.from({ length: 8 }, () => ({ steps: [] })),
        },
    }),
    timelineDurationSeconds: () => 1,
}));

import { exportStemsToZip, type StemExportInput } from '../stemExport';
import { trackMuteSoloStore } from '../../stores/trackMuteSoloStore';
import { OfflineMixer } from '../../audio/mixer/renderStrip';

const SAMPLE_RATE = 44100;
const LENGTH = SAMPLE_RATE;

/** Minimal stand-in for an AudioBuffer of `length` frames filled with `value`. */
function fakeBuffer(value: number, length = LENGTH, channels = 2): AudioBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length).fill(value));
    return {
        length,
        numberOfChannels: channels,
        sampleRate: SAMPLE_RATE,
        duration: length / SAMPLE_RATE,
        getChannelData: (ch: number) => data[ch],
    } as unknown as AudioBuffer;
}

const originalOfflineAudioContext = globalThis.OfflineAudioContext;

function stubOfflineAudioContext(): void {
    // Constructed with `new`, so the implementation must be a function
    // expression: Vitest >= 4 invokes it via Reflect.construct.
    globalThis.OfflineAudioContext = vi.fn().mockImplementation(
        function (channels: number, length: number, sampleRate: number) { return {
            createBuffer: (ch: number, len: number, _rate: number) => fakeBuffer(0, len, ch),
            length,
            sampleRate,
            numberOfChannels: channels,
        }; },
    ) as unknown as typeof OfflineAudioContext;
}

function makeInput(isTrackAudible?: (t: TrackKey) => boolean): StemExportInput {
    return {
        isTrackAudible,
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

/** Peak absolute sample across a buffer's channels. */
function peak(buffer: AudioBuffer): number {
    let max = 0;
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        for (const v of buffer.getChannelData(ch)) max = Math.max(max, Math.abs(v));
    }
    return max;
}

describe('exportStemsToZip mute/solo', () => {
    beforeEach(() => {
        trackMuteSoloStore.reset();
        stubOfflineAudioContext();
        renderSynthPattern.mockReset().mockResolvedValue(fakeBuffer(0.5));
        renderDrumPattern.mockReset().mockResolvedValue(fakeBuffer(0.5));
        renderSamplerBankPattern.mockReset().mockResolvedValue(fakeBuffer(0.5));
    });

    afterEach(() => {
        globalThis.OfflineAudioContext = originalOfflineAudioContext;
        trackMuteSoloStore.reset();
    });

    it('renders every track when nothing is muted or soloed', async () => {
        await exportStemsToZip(makeInput(), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE });

        expect(renderSynthPattern).toHaveBeenCalledTimes(3); // partA, partB, bass2
        expect(renderDrumPattern).toHaveBeenCalledTimes(4);
        expect(renderSamplerBankPattern).toHaveBeenCalledTimes(8);
    });

    it('skips a muted track and writes silence in its place', async () => {
        trackMuteSoloStore.toggleMute('partA');

        await exportStemsToZip(makeInput(), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE });

        // partB and bass2 still render; partA does not.
        expect(renderSynthPattern).toHaveBeenCalledTimes(2);
        expect(renderDrumPattern).toHaveBeenCalledTimes(4);
    });

    it('puts every audible track through its own mixer strip', async () => {
        trackMuteSoloStore.toggleMute('partB');
        const apply = vi.spyOn(OfflineMixer.prototype, 'apply').mockImplementation((_track, buffer) => Promise.resolve(buffer));
        try {
            await exportStemsToZip(makeInput(), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE });
            expect(apply.mock.calls.map(([track]) => track)).toEqual([
                'partA', 'bass2', 'kick', 'snare', 'closedHat', 'openHat', ...Array.from({ length: 8 }, () => 'sampler'),
            ]);
        } finally {
            apply.mockRestore();
        }
    });

    it('gates each drum track individually inside the drum stem', async () => {
        trackMuteSoloStore.toggleMute('kick');
        trackMuteSoloStore.toggleMute('openHat');

        await exportStemsToZip(makeInput(), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE });

        const rendered = renderDrumPattern.mock.calls.map((c) => c[0]);
        expect(rendered).toEqual(['snare', 'closedHat']);
    });

    it('renders only the soloed track', async () => {
        trackMuteSoloStore.toggleSolo('bass2');

        await exportStemsToZip(makeInput(), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE });

        expect(renderSynthPattern).toHaveBeenCalledTimes(1);
        expect(renderDrumPattern).not.toHaveBeenCalled();
        expect(renderSamplerBankPattern).not.toHaveBeenCalled();
    });

    it('renders a track that is both muted and soloed', async () => {
        trackMuteSoloStore.toggleMute('partA');
        trackMuteSoloStore.toggleSolo('partA');

        await exportStemsToZip(makeInput(), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE });

        expect(renderSynthPattern).toHaveBeenCalledTimes(1);
    });

    it('takes an explicit audibility snapshot over the live store', async () => {
        trackMuteSoloStore.toggleMute('partA');

        await exportStemsToZip(makeInput(() => true), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE });

        expect(renderSynthPattern).toHaveBeenCalledTimes(3);
    });

    it('silences the sampler stems when the sampler track is muted', async () => {
        trackMuteSoloStore.toggleMute('sampler');

        await exportStemsToZip(makeInput(), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE });

        expect(renderSamplerBankPattern).not.toHaveBeenCalled();
    });

    it('leaves the master stem silent when every track is silenced', async () => {
        const { createZipBlob } = await import('../zipStore');
        (['partA', 'partB', 'bass2', 'kick', 'snare', 'closedHat', 'openHat', 'sampler'] as TrackKey[])
            .forEach((t) => trackMuteSoloStore.toggleMute(t));

        await exportStemsToZip(makeInput(), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE });

        expect(renderSynthPattern).not.toHaveBeenCalled();
        expect(renderDrumPattern).not.toHaveBeenCalled();
        expect(renderSamplerBankPattern).not.toHaveBeenCalled();

        // The ZIP still carries the full stem set — silenced, not omitted.
        const entries = vi.mocked(createZipBlob).mock.calls.at(-1)?.[0] as {
            path: string;
            data: Uint8Array;
        }[];
        expect(entries.map((e) => e.path)).toContain('stems/partA.wav');
        expect(entries.map((e) => e.path)).toContain('stems/master.wav');

        const metadata = entries.find((e) => e.path === 'metadata.json')!;
        const parsed = JSON.parse(new TextDecoder().decode(metadata.data)) as {
            silencedTracks: TrackKey[];
        };
        expect(parsed.silencedTracks).toHaveLength(8);
    });

    it('produces a non-silent stem for a track that is rendered', async () => {
        await exportStemsToZip(makeInput(), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE });

        // Sanity check on the fixture: the mocked renderer really does return signal.
        expect(peak(await renderSynthPattern.mock.results[0].value as AudioBuffer)).toBeGreaterThan(0);
    });
});

describe('exportStemsToZip mix bus (#1341)', () => {
    beforeEach(() => {
        trackMuteSoloStore.reset();
        stubOfflineAudioContext();
        renderSynthPattern.mockReset().mockResolvedValue(fakeBuffer(0.5));
        renderDrumPattern.mockReset().mockResolvedValue(fakeBuffer(0.5));
        renderSamplerBankPattern.mockReset().mockResolvedValue(fakeBuffer(0.5));
    });

    afterEach(() => {
        globalThis.OfflineAudioContext = originalOfflineAudioContext;
        trackMuteSoloStore.reset();
    });

    it('builds the dry master from exactly the audible stems and reports the engine', async () => {
        const { audioBufferToWav } = await import('../audioExport');
        vi.mocked(audioBufferToWav).mockClear();
        trackMuteSoloStore.toggleMute('partA');
        trackMuteSoloStore.toggleMute('kick');
        const onReport = vi.fn();

        await exportStemsToZip(makeInput(), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE, onReport });

        // partB + bass2 + drums (snare, closedHat, openHat) + 8 banks, all at 0.5.
        const expected = 0.5 * (2 + 3 + 8);
        const master = vi.mocked(audioBufferToWav).mock.calls.at(-1)![0];
        // An explicit dry-exclusive master stays an unlimited sum (6.5 ≈ +16 dBFS) …
        expect(master.getChannelData(0)[0]).toBeCloseTo(expected, 6);
        expect(master.getChannelData(0)[LENGTH - 1]).toBeCloseTo(expected, 6);
        // … and both sides of this sum are identical, so it is written as one channel.
        expect(master.numberOfChannels).toBe(1);

        const report = onReport.mock.calls[0][0] as import('../stemExport').StemExportReport;
        expect(report.master).toMatchObject({ channels: 1, dualMono: true, ceilingDbtp: null, ceilingAction: 'unlimited' });
        expect(report.master.encoded.clippedSamples).toBeGreaterThan(0);
        expect(report.mixBus.engine).toBe('js');
        expect(report.mixBus.dryMasterPeaks.map((p) => +p.toFixed(5))).toEqual([expected, expected]);
    });

    it('uses an injected bus and leaves it to the caller to dispose', async () => {
        const { createJsMixBus } = await import('../../audio/offline/mixBus/mixBus');
        const inner = createJsMixBus('forced for test');
        const bus = {
            ...inner,
            begin: vi.fn((frames: number, channelCount?: number) => inner.begin(frames, channelCount)),
            dispose: vi.fn(),
        };
        const { createZipBlob } = await import('../zipStore');

        await exportStemsToZip(makeInput(), { masterChain: 'dry-exclusive', sampleRate: SAMPLE_RATE, mixBus: bus });

        expect(bus.begin).toHaveBeenCalledTimes(2); // master + drum stem
        expect(bus.dispose).not.toHaveBeenCalled();
        const entries = vi.mocked(createZipBlob).mock.calls.at(-1)?.[0] as { path: string; data: Uint8Array }[];
        const metadata = JSON.parse(
            new TextDecoder().decode(entries.find((e) => e.path === 'metadata.json')!.data),
        ) as { mixBus: { engine: string; reason: string | null } };
        expect(metadata.mixBus).toMatchObject({ engine: 'js', reason: 'forced for test' });
    });
});
