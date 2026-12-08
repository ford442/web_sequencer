import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useLyricHandlers } from '../useLyricHandlers';
import { SupertonicService } from '../../../services/Supertonic';
import { trackMuteSoloStore } from '../../../stores/trackMuteSoloStore';
import { syllablePriors } from '../vocalPriors';

vi.mock('../../../services/Supertonic', () => ({
    SupertonicService: {
        getInstance: vi.fn()
    }
}));

vi.mock('../../../utils/resampleAudioBuffer', () => ({
    ensureBufferMatchesContext: vi.fn().mockResolvedValue({}),
}));

vi.mock('../../../stores/transportMixStore', () => ({
    transportMixStore: {
        getSnapshot: vi.fn().mockReturnValue({ swing: 50, stepCount: 16, trackLengths: { kick: 16, snare: 16, closedHat: 16, openHat: 16 } })
    }
}));

type LyricDeps = Parameters<typeof useLyricHandlers>[0];
type MutableDeps = Omit<LyricDeps, 'currentScale' | 'setCurrentScale'> & {
    currentScale: LyricDeps['currentScale'];
    setCurrentScale: ReturnType<typeof vi.fn>;
};

describe('useLyricHandlers', () => {
    let deps: MutableDeps;
    let mockSupertonic: Record<string, unknown>;

    beforeEach(() => {
        mockSupertonic = {
            generate: vi.fn().mockResolvedValue(new Float32Array()),
            getOutputSampleRate: vi.fn().mockReturnValue(44100),
            getLastTokenDurations: vi.fn().mockReturnValue([]),
            isReady: true,
            currentStyle: {},
            textProcessor: {},
            cfgs: {}
        };
        vi.mocked(SupertonicService).getInstance.mockReturnValue(mockSupertonic as unknown as SupertonicService);

        deps = ({
            audioEngine: {
                context: { createBuffer: vi.fn().mockReturnValue({ getChannelData: vi.fn().mockReturnValue({ set: vi.fn() }) }) },
                prepareVocal: vi.fn(),
                getAlignment: vi.fn().mockReturnValue({ phonemes: [{ phoneme: 'AH', start: 0, end: 1 }] })
            },
            patternRef: { current: { kick: { steps: [] }, snare: { steps: [] }, closedHat: { steps: [] }, openHat: { steps: [] }, sampler: [] } },
            tempoRef: { current: 120 },
            activeSamplerBankRef: { current: 0 },
            samplerRef: { current: [] },
            setPattern: vi.fn(),
            setSampler: vi.fn(),
            setTtsPhrases: vi.fn(),
            setIsGenerating: vi.fn(),
            setIsLyricTrackVisible: vi.fn(),
            ttsPhrases: [],
            activeSamplerBank: 0,
            handleLoadSample: vi.fn().mockResolvedValue(undefined),
            updateStorageForTrack: vi.fn(),
            showToast: vi.fn(),
            setActiveAlignment: vi.fn(),
            currentScale: null,
            setCurrentScale: vi.fn(),
        } as unknown as MutableDeps);
    });

    it('sets Minor scale on negative sentiment when currentScale is null', async () => {
        const { result } = renderHook(() => useLyricHandlers(deps as unknown as LyricDeps));

        await act(async () => {
            await result.current.handleTextToDrums('I hate this cold dark pain');
        });

        expect(deps.setCurrentScale).toHaveBeenCalledWith({ root: 'C', scale: 'Minor', tuning: '12-TET' });
    });

    it('does not set scale on negative sentiment when currentScale is already set', async () => {
        deps.currentScale = { root: 'D', scale: 'Major', tuning: '12-TET' };
        const { result } = renderHook(() => useLyricHandlers(deps as unknown as LyricDeps));

        await act(async () => {
            await result.current.handleTextToDrums('I hate this cold dark pain');
        });

        expect(deps.setCurrentScale).not.toHaveBeenCalled();
    });

    describe('handleGenerateVocals', () => {
        const note = { note: 'C4', velocity: 1 };
        const laneWith = (...at: number[]) => {
            const steps = Array(32).fill(null);
            at.forEach((i) => { steps[i] = note; });
            return { steps };
        };

        beforeEach(() => trackMuteSoloStore.reset());

        it('renders every bank with a phrase on its syllable steps, then mutes Synth B', async () => {
            const phrases = Array<string>(8).fill('');
            phrases[0] = 'la la';
            phrases[3] = 'hold on';
            phrases[5] = 'Hello World';
            deps.ttsPhrases = phrases;
            const sampler = Array.from({ length: 8 }, () => ({ steps: Array(32).fill(null) }));
            sampler[0] = laneWith(0, 4);
            sampler[3] = laneWith(8, 16);
            (deps.patternRef.current as { sampler: unknown }).sampler = sampler;

            const { result } = renderHook(() => useLyricHandlers(deps as unknown as LyricDeps));
            await act(async () => { await result.current.handleGenerateVocals(); });

            expect(mockSupertonic.generate).toHaveBeenCalledTimes(2);
            expect(mockSupertonic.generate).toHaveBeenNthCalledWith(1, 'la la');
            expect(mockSupertonic.generate).toHaveBeenNthCalledWith(2, 'hold on');
            expect(deps.handleLoadSample).toHaveBeenCalledWith('bank_0', expect.anything(), undefined, { bankIndex: 0, skipVocalPrep: true });
            expect(deps.handleLoadSample).toHaveBeenCalledWith('bank_3', expect.anything(), undefined, { bankIndex: 3, skipVocalPrep: true });
            const prepare = deps.audioEngine!.prepareVocal as ReturnType<typeof vi.fn>;
            expect(prepare).toHaveBeenCalledWith(0, 'la la', syllablePriors('la la', [4, 28]));
            expect(prepare).toHaveBeenCalledWith(3, 'hold on', syllablePriors('hold on', [8, 16]));
            expect(trackMuteSoloStore.isMuted('partB')).toBe(true);
        });

        it('does nothing and mutes nothing when no bank has a phrase', async () => {
            deps.ttsPhrases = Array<string>(8).fill('Hello World');
            const { result } = renderHook(() => useLyricHandlers(deps as unknown as LyricDeps));
            await act(async () => { await result.current.handleGenerateVocals(); });

            expect(mockSupertonic.generate).not.toHaveBeenCalled();
            expect(trackMuteSoloStore.isMuted('partB')).toBe(false);
        });
    });
});
