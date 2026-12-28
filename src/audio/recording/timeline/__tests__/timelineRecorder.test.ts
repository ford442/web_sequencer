/**
 * The timeline recorder against a clock of its own: what REC, the song steps and
 * STOP make of the arrangement. The real take path is `tests/timeline-recording.spec.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setArrangementRange } from '@/arrangement/range';
import { nextSongStep, songWrapAt } from '@/arrangement/songPosition';
import { compSpans } from '@/arrangement/takes';
import { addAudioTrack } from '@/arrangement/audioTracks';
import { audioTrackStore } from '@/stores/audioTrackStore';
import { arrangementStore } from '@/stores/songRecordStore';
import { isTimelineRecording, timelineRecordStore, timelineTap, type TimelineRecordHost } from '@/stores/timelineRecordStore';
import { transportMixStore } from '@/stores/transportMixStore';
import type { AudioClip } from '@/types/song';
import type { LiveInput } from '../../liveInput';
import type { TakeMeta } from '../../takeProtocol';
import { INPUT_LATENCY_STORAGE_KEY, inputLatencyKey } from '../../latency';
import { TimelineRecorder, takesOfPasses, type TimelineRecorderDeps } from '../TimelineRecorder';

const RATE = 48000;
const MEDIA = 'c'.repeat(64);
/** A 16th at 120 BPM. */
const STEP = 6000;
const TAKE_START = 900;
const OUTPUT_LATENCY = 480;
const INPUT_LATENCY = 1200;

const context = { sampleRate: RATE, baseLatency: 0, outputLatency: OUTPUT_LATENCY / RATE, currentTime: 0 };
const track = Object.assign(new EventTarget(), {}) as unknown as MediaStreamTrack;
const closeInput = vi.fn();
const input = { label: 'Interface', settings: { groupId: 'g' }, track, channels: 1, fellBackToDefault: false, keptProcessing: [], close: closeInput } as unknown as LiveInput;

let transportStop: () => void;
let stopFrame = vi.fn();
let deps: { [K in keyof TimelineRecorderDeps]: TimelineRecorderDeps[K] & ReturnType<typeof vi.fn> };
let host: { [K in 'blocked' | 'playSong']: ReturnType<typeof vi.fn> } & Omit<TimelineRecordHost, 'blocked' | 'playSong'>;
let recorder: TimelineRecorder;

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const state = () => timelineRecordStore.getSnapshot();
const audioClipsNow = () => arrangementStore.getSnapshot().clips.filter((c): c is AudioClip => c.kind === 'audio');

/** Play `count` song steps from `pos` on; each is posted 40 ms ahead of its frame. */
function play(pos: number, count: number, firstFrame = 48000): number {
    let frame = firstFrame;
    for (let n = 0; n < count; n++) {
        const arrangement = arrangementStore.getSnapshot();
        context.currentTime = (frame - 1920) / RATE;
        timelineTap.onStep?.(pos, frame / RATE);
        pos = nextSongStep(pos, songWrapAt(arrangement, pos, isTimelineRecording()));
        frame += STEP;
    }
    context.currentTime = (frame - 100) / RATE;
    return frame;
}

beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(INPUT_LATENCY_STORAGE_KEY, JSON.stringify({
        [inputLatencyKey(input, RATE)]: { ms: INPUT_LATENCY / RATE * 1000, outputMs: OUTPUT_LATENCY / RATE * 1000, source: 'measured' },
    }));
    transportMixStore.setTempo(120);
    audioTrackStore.set(addAudioTrack({ tracks: [], media: {} }, 'audio-1').state);
    arrangementStore.set({ clips: [], lengthSteps: 64 });
    context.currentTime = 0;
    stopFrame = vi.fn();
    host = { context: context as unknown as AudioContext, blocked: vi.fn(() => null), playSong: vi.fn(() => Promise.resolve()) };
    let takes = 0;
    deps = {
        host: vi.fn(() => host as unknown as TimelineRecordHost),
        openInput: vi.fn(() => Promise.resolve(input)),
        startTake: vi.fn(() => {
            const id = `t${++takes}`;
            return Promise.resolve({
                id, sampleRate: RATE, channels: 1 as const, started: Promise.resolve(TAKE_START), onProgress: vi.fn(),
                stop: (frame?: number) => {
                    stopFrame(frame);
                    return Promise.resolve({ id, startFrame: TAKE_START, droppedFrames: 0 } as TakeMeta);
                },
                abort: vi.fn(() => Promise.resolve()),
            });
        }),
        importTake: vi.fn((_id: string) => Promise.resolve({ mediaId: MEDIA, sampleRate: RATE, channels: 1, frames: 1e6, peaks: new Uint8Array() })),
        discardTake: vi.fn(() => Promise.resolve()),
        primePeaks: vi.fn(),
        setRecording: vi.fn(),
        onTransportStop: vi.fn((cb: () => void) => { transportStop = cb; return () => undefined; }),
    } as unknown as typeof deps;
    recorder = new TimelineRecorder(deps);
});

afterEach(() => {
    recorder.dispose();
    audioTrackStore.reset();
    arrangementStore.reset();
});

describe('TimelineRecorder', () => {
    it('puts the take on the bar it was played at, the latency in its source offset', async () => {
        await recorder.arm('audio-1');
        expect(state()).toMatchObject({ armed: 'audio-1', phase: 'ready' });
        await recorder.toggle();
        expect(state().phase).toBe('waiting');
        expect(deps.setRecording).toHaveBeenLastCalledWith(true);
        expect(host.playSong).toHaveBeenCalledOnce();
        // The take was running before the song began.
        expect(deps.startTake.mock.invocationCallOrder[0]).toBeLessThan(host.playSong.mock.invocationCallOrder[0]);
        const end = play(0, 32);
        expect(state()).toMatchObject({ phase: 'recording', pass: 1, fromStep: 0 });
        transportStop();
        await flush();
        const [clip] = audioClipsNow();
        expect(clip).toMatchObject({ track: 'audio-1', startStep: 0, lengthSteps: 32, mediaId: MEDIA });
        expect(clip.offsetFrames).toBe(48000 - TAKE_START + OUTPUT_LATENCY + INPUT_LATENCY);
        // The take ran on until the last step had come back through the input.
        expect(stopFrame.mock.calls[0][0]).toBeGreaterThanOrEqual(end + OUTPUT_LATENCY + INPUT_LATENCY);
        expect(audioTrackStore.getSnapshot().media[MEDIA]).toMatchObject({ name: 'Audio 1 take 1', sampleRate: RATE, frames: 1e6 });
        expect(deps.discardTake).toHaveBeenCalledWith('t1');
        expect(state().phase).toBe('ready');
        expect(timelineTap.onStep).toBeNull();
    });

    it('makes a take of every round of the loop, the last whole one playing', async () => {
        arrangementStore.set((a) => setArrangementRange(a, { startStep: 16, endStep: 32, mode: 'loop' }));
        await recorder.arm('audio-1');
        await recorder.toggle();
        play(16, 3 * 16 + 2);
        expect(state().pass).toBe(4);
        transportStop();
        await flush();
        const [clip] = audioClipsNow();
        // The fourth round was a stub.
        expect(clip.takes?.map((t) => t.offsetFrames - clip.offsetFrames)).toEqual([0, 16 * STEP, 32 * STEP]);
        expect(compSpans(clip)).toEqual([{ from: 16, to: 32, take: 't1-3' }]);
        expect(audioTrackStore.getSnapshot().media[MEDIA].name).toBe('Audio 1 take 1–3');
    });

    it('punches in and out, and leaves the transport running', async () => {
        arrangementStore.set((a) => setArrangementRange(a, { startStep: 16, endStep: 24, mode: 'punch' }));
        await recorder.arm('audio-1');
        await recorder.toggle();
        play(0, 40);
        await flush();
        expect(audioClipsNow()).toMatchObject([{ startStep: 16, lengthSteps: 8, offsetFrames: 48000 + 16 * STEP - TAKE_START + OUTPUT_LATENCY + INPUT_LATENCY }]);
        expect(state().phase).toBe('ready');
    });

    it('records from the next bar when the song is already playing, until REC is pressed again', async () => {
        await recorder.arm('audio-1');
        await recorder.toggle();
        play(21, 30);
        await recorder.toggle();
        await flush();
        expect(audioClipsNow()).toMatchObject([{ startStep: 32, lengthSteps: 19 }]);
    });

    it('puts nothing on the timeline when stopped in the count-in', async () => {
        await recorder.arm('audio-1');
        await recorder.toggle();
        transportStop();
        await flush();
        expect(audioClipsNow()).toEqual([]);
        expect(deps.importTake).not.toHaveBeenCalled();
        expect(state()).toMatchObject({ phase: 'ready', message: null });
    });

    it('keeps the take file and says so when it cannot be placed', async () => {
        deps.importTake.mockRejectedValueOnce(new Error('out of storage'));
        await recorder.arm('audio-1');
        await recorder.toggle();
        play(0, 16);
        transportStop();
        await flush();
        expect(audioClipsNow()).toEqual([]);
        expect(deps.discardTake).not.toHaveBeenCalled();
        expect(state().message).toContain('out of storage');
    });

    it('does not start while session clips play, and says why', async () => {
        host.blocked.mockReturnValue('Stop the session clips first.');
        await recorder.arm('audio-1');
        await recorder.toggle();
        expect(deps.startTake).not.toHaveBeenCalled();
        expect(state()).toMatchObject({ phase: 'ready', message: 'Stop the session clips first.' });
    });

    it('closes the input on disarm, and disarms when permission is refused', async () => {
        await recorder.arm('audio-1');
        await recorder.arm(null);
        expect(closeInput).toHaveBeenCalled();
        expect(state()).toMatchObject({ armed: null, phase: 'off' });
        deps.openInput.mockRejectedValueOnce(new Error('Permission denied'));
        await recorder.arm('audio-1');
        expect(state()).toMatchObject({ armed: null, phase: 'off', message: 'Could not open the input: Permission denied' });
    });

    it('places what there is when the input is unplugged', async () => {
        await recorder.arm('audio-1');
        await recorder.toggle();
        play(0, 16);
        track.dispatchEvent(new Event('ended'));
        await flush();
        expect(audioClipsNow()).toMatchObject([{ startStep: 0, lengthSteps: 16 }]);
        expect(state()).toMatchObject({ armed: null, message: 'The input was disconnected.' });
    });

    it('keeps the only pass however short, drops a stub after whole ones', () => {
        const p = (startStep: number, endStep: number, complete: boolean) => ({ startStep, endStep, startFrame: 0, complete });
        expect(takesOfPasses([p(0, 2, false)], 4)).toMatchObject({ kept: [{}], chosen: 0 });
        expect(takesOfPasses([p(0, 16, true), p(0, 2, false)], 4)).toMatchObject({ kept: [{ endStep: 16 }], chosen: 0 });
        expect(takesOfPasses([p(0, 16, true), p(0, 10, false)], 4)).toMatchObject({ kept: [{}, {}], chosen: 0 });
    });
});
