import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecordingInput } from '@/utils/audioInputDevice';
import { patchTimelineRecord, timelineRecordHost, timelineRecordStore } from '@/stores/timelineRecordStore';

const mocks = vi.hoisted(() => ({
    calibrateInput: vi.fn(() => Promise.resolve({ inputMs: 8.25, outputMs: 20 })),
    openRecordingInput: vi.fn(),
    isPlaying: vi.fn(() => false),
    armedInput: { label: 'Interface <1>', settings: { groupId: 'g' }, close: vi.fn() },
}));
vi.mock('@/audio/recording/calibrate', () => ({ calibrateInput: mocks.calibrateInput }));
vi.mock('@/audio/recording/takeRecorder', () => ({ startTake: vi.fn(), decodeTake: vi.fn() }));
vi.mock('@/audio/recording/liveInput', () => ({ runInput: (_context: unknown, opened: unknown) => opened }));
vi.mock('@/audio/recording/timeline/timelineRecorder.live', () => ({ timelineRecorder: { openInput: mocks.armedInput } }));
vi.mock('@/utils/audioInputDevice', () => ({ openRecordingInput: mocks.openRecordingInput }));
vi.mock('@/midi/clock/TransportClockController', () => ({ transportClockController: { isPlaying: mocks.isPlaying } }));

import { createHudLatencySection } from '../engineHudLatency';

const closeInput = vi.fn();
const input = { label: 'Interface <1>', settings: { groupId: 'g' }, close: closeInput } as unknown as RecordingInput;

function mount() {
    const root = document.createElement('div');
    const section = createHudLatencySection(() => { root.innerHTML = section.html(); });
    section.setInput(input);
    root.innerHTML = section.html();
    const el = (id: string) => root.querySelector<HTMLInputElement>(`#${id}`) as HTMLInputElement;
    return { root, section, el, shown: () => root.querySelector('[data-testid="hud-recording-latency"]')?.textContent };
}

beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.isPlaying.mockReturnValue(false);
    mocks.openRecordingInput.mockResolvedValue(input);
    timelineRecordHost.current = {
        context: { sampleRate: 48000, baseLatency: 0.005, outputLatency: 0.02 } as AudioContext, blocked: () => null, playSong: () => Promise.resolve(),
    };
});
afterEach(() => {
    timelineRecordHost.current = null;
    timelineRecordStore.reset();
});

describe('HUD recording latency', () => {
    it('shows the sum a take is moved by, and that it is only an estimate', () => {
        const { root, shown } = mount();
        expect(shown()).toBe('25.0 ms');
        expect(root.textContent).toContain('output 20.0 + input 5.0 ms (estimate');
    });

    it('measures, stores and closes the input', async () => {
        const { root, section, el, shown } = mount();
        expect(section.onClick(el('hud-latency-calibrate'))).toBe(true);
        expect(root.textContent).toContain('Measuring');
        await vi.waitFor(() => expect(shown()).toBe('28.3 ms'));
        expect(root.textContent).toContain('(measured)');
        expect(closeInput).toHaveBeenCalled();
        section.onClick(el('hud-latency-reset'));
        expect(shown()).toBe('25.0 ms');
    });

    it('measures the armed track\'s own input, and leaves it open', async () => {
        patchTimelineRecord({ armed: 'audio-1', phase: 'ready' });
        const { root, section, el } = mount();
        section.onClick(el('hud-latency-calibrate'));
        await vi.waitFor(() => expect(root.textContent).toContain('Exact for as long as the track stays armed'));
        expect(mocks.calibrateInput).toHaveBeenCalledWith(expect.anything(), mocks.armedInput, expect.anything());
        expect(mocks.openRecordingInput).not.toHaveBeenCalled();
        expect(mocks.armedInput.close).not.toHaveBeenCalled();
    });

    it('does not measure over the song, and shows why it failed', async () => {
        mocks.isPlaying.mockReturnValue(true);
        const { root, section, el } = mount();
        section.onClick(el('hud-latency-calibrate'));
        await vi.waitFor(() => expect(root.textContent).toContain('Stop playback first.'));
        expect(mocks.calibrateInput).not.toHaveBeenCalled();
    });

    it('takes a number by hand', () => {
        const { root, section, el, shown } = mount();
        el('hud-latency-manual').value = '-3.5';
        expect(section.onChange(el('hud-latency-manual'))).toBe(true);
        expect(shown()).toBe('16.5 ms');
        expect(root.textContent).toContain('set by hand');
    });

    it('shows nothing before the engine is up', () => {
        timelineRecordHost.current = null;
        expect(mount().root.innerHTML).toBe('');
    });
});
