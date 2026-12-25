import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { WaveformDisplay } from '../WaveformDisplay';
import type { AlignmentResult } from '../../engines/rubberband/PhonemeAligner';
import { stubCanvasContexts, stubElementBox, stubFrames, stubPixelRatio } from '../../webgpu/__tests__/fakeGraphics';

describe('WaveformDisplay', () => {
    it('renders with correct accessibility label when no buffer is loaded', () => {
        const sliceHighlightRef = { current: null };
        render(<WaveformDisplay buffer={null} alignment={null} sliceHighlightRef={sliceHighlightRef} />);

        expect(screen.getByText('No sample loaded')).toBeInTheDocument();
        expect(screen.getByText('Load an audio file to view and slice the waveform.')).toBeInTheDocument();
    });

    it('renders with correct accessibility label when buffer is loaded', () => {
        const sliceHighlightRef = { current: null };
        const mockBuffer = {
            duration: 1,
            length: 100,
            sampleRate: 44100,
            numberOfChannels: 1,
            getChannelData: () => new Float32Array(100)
        } as unknown as AudioBuffer;

        render(<WaveformDisplay buffer={mockBuffer} alignment={null} sliceHighlightRef={sliceHighlightRef} />);

        const display = screen.getAllByRole('img')[0];
        expect(display).toHaveAttribute('aria-label', 'Waveform visualization: Sample loaded');
        expect(display).toHaveAttribute('title', 'Waveform visualization: Sample loaded');
    });

    it('renders with correct accessibility label when buffer and alignment are loaded', () => {
        const sliceHighlightRef = { current: null };
        const mockBuffer = {
            duration: 1,
            length: 100,
            sampleRate: 44100,
            numberOfChannels: 1,
            getChannelData: () => new Float32Array(100)
        } as unknown as AudioBuffer;

        const mockAlignment: AlignmentResult = {
            phonemes: [{ phoneme: 'AH', start: 0, end: 1, isVowel: true }],
            sampleRate: 44100,
            duration: 1,
            text: 'test'
        };

        render(<WaveformDisplay buffer={mockBuffer} alignment={mockAlignment} sliceHighlightRef={sliceHighlightRef} />);

        const display = screen.getAllByRole('img')[0];
        expect(display).toHaveAttribute('aria-label', 'Waveform visualization: Sample loaded with phoneme alignment');
        expect(display).toHaveAttribute('title', 'Waveform visualization: Sample loaded with phoneme alignment');
    });
});

/** A sample that counts every value read from it. */
function countingBuffer(seconds: number) {
    const sampleRate = 44100;
    const length = seconds * sampleRate;
    const reads = { count: 0 };
    const samples = new Proxy(new Float32Array(length), {
        get(target, key) {
            if (typeof key === 'string' && /^\d+$/.test(key)) reads.count += 1;
            return Reflect.get(target, key, target) as unknown;
        },
    });
    const buffer = { duration: seconds, length, sampleRate, numberOfChannels: 1, getChannelData: () => samples };
    return { buffer: buffer as unknown as AudioBuffer, length, reads };
}

const slices = (count: number, seconds: number): AlignmentResult => ({
    phonemes: Array.from({ length: count }, (_, i) => ({
        phoneme: `S${i + 1}`, start: (i / count) * seconds, end: ((i + 1) / count) * seconds, isVowel: true,
    })),
    sampleRate: 44100,
    duration: seconds,
    text: '',
});

describe('WaveformDisplay drawing', () => {
    const WIDTH = 300;
    let display: ReturnType<typeof stubPixelRatio>;
    let frames: ReturnType<typeof stubFrames>;
    let restoreBox: () => void;

    beforeEach(() => {
        display = stubPixelRatio(1);
        frames = stubFrames();
        // Half a pixel at most ratios: the size the old code never matched, so it reallocated on every draw.
        restoreBox = stubElementBox(WIDTH, 47);
        stubCanvasContexts({ webgpu: false });
    });
    afterEach(() => {
        restoreBox();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('reads a sliced 30 s sample once, however many slices play', () => {
        const { buffer, length, reads } = countingBuffer(30);
        const highlight = { current: null as ((slice: number) => void) | null };
        const { container } = render(<WaveformDisplay buffer={buffer} alignment={slices(16, 30)} sliceHighlightRef={highlight} />);
        act(() => frames.run());
        expect(reads.count).toBe(length);

        reads.count = 0;
        const [wave, layer] = [...container.querySelectorAll('canvas')];
        const waveDraws = vi.fn();
        const highlights = vi.fn();
        (wave.getContext('2d') as CanvasRenderingContext2D).fillRect = waveDraws;
        (layer.getContext('2d') as CanvasRenderingContext2D).strokeRect = highlights;
        for (let slice = 0; slice < 16; slice++) {
            act(() => highlight.current?.(slice));
            act(() => frames.run());
        }
        expect(reads.count).toBe(0);
        expect(waveDraws).not.toHaveBeenCalled();
        expect(highlights).toHaveBeenCalledTimes(16);
        expect(highlights).toHaveBeenLastCalledWith((15 / 16) * WIDTH, 0, WIDTH / 16, 47);
    });

    it('does not read it again for moved slices or another display', () => {
        const { buffer, reads } = countingBuffer(30);
        const highlight = { current: null };
        const { container, rerender } = render(<WaveformDisplay buffer={buffer} alignment={slices(4, 30)} sliceHighlightRef={highlight} />);
        act(() => frames.run());
        reads.count = 0;
        rerender(<WaveformDisplay buffer={buffer} alignment={slices(5, 30)} sliceHighlightRef={highlight} />);
        act(() => frames.run());
        for (const ratio of [2, 3, 1.5]) {
            act(() => display.set(ratio));
            act(() => frames.run());
            for (const canvas of container.querySelectorAll('canvas')) {
                expect(canvas.width).toBe(WIDTH * ratio);
                expect(canvas.height).toBe(Math.floor(47 * ratio));
            }
        }
        expect(reads.count).toBe(0);
    });
});
