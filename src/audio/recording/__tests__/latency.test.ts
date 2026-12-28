import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bestLag, calibrateInput, calibrationClick, measureRoundTrip } from '../calibrate';
import { placementLatencyFrames, recordingLatency, storeInputLatency } from '../latency';
import type { LiveInput } from '../liveInput';
import type { TakeSession } from '../takeRecorder';

const RATE = 48000;
const input = (label = 'Mic', groupId = 'g1', latency?: number) =>
    ({ label, settings: { groupId, ...(latency === undefined ? {} : { latency }) } }) as unknown as LiveInput;
const context = (outputLatency?: number, sampleRate = RATE) => ({ sampleRate, baseLatency: 0.005, outputLatency }) as AudioContext;

/** Deterministic noise in −1..1. */
function noise(length: number, seed = 1): Float32Array {
    let s = seed;
    return Float32Array.from({ length }, () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x40000000) - 1);
}

/** What the input hears of the clicks at `expected`, `lag` frames late. */
function recording(expected: number[], lag: number, { gain = 0.2, hiss = 0, invert = false } = {}): Float32Array {
    const click = calibrationClick(RATE);
    const out = noise(expected[expected.length - 1] + RATE).map((v) => v * hiss);
    for (const at of expected) click.forEach((v, i) => { out[at + lag + i] += v * gain * (invert ? -1 : 1); });
    return out;
}
const expected = [0, 1, 2, 3, 4, 5].map((i) => 5000 + i * 33600);

describe('measureRoundTrip', () => {
    it.each([0, 1, 733, 9600, 28000])('finds a lag of %i frames to the frame', (lag) => {
        expect(measureRoundTrip(recording(expected, lag), expected, RATE)).toBe(lag);
    });

    it('finds quiet clicks under louder hiss, and an inverted input', () => {
        const lag = measureRoundTrip(recording(expected, 1500, { gain: 0.05, hiss: 0.02 }), expected, RATE);
        expect(Math.abs((lag ?? 0) - 1500)).toBeLessThanOrEqual(1);
        expect(measureRoundTrip(recording(expected, 1500, { invert: true }), expected, RATE)).toBe(1500);
    });

    it('says so when the clicks are not there: silence, hiss, a hum', () => {
        const length = expected[5] + RATE;
        expect(measureRoundTrip(new Float32Array(length), expected, RATE)).toBeNull();
        expect(measureRoundTrip(noise(length), expected, RATE)).toBeNull();
        expect(measureRoundTrip(Float32Array.from({ length }, (_, i) => Math.sin(i * 0.0131) * 0.3), expected, RATE)).toBeNull();
    });

    it('is not misled by a loud thump away from the click', () => {
        const signal = new Float32Array(4000);
        calibrationClick(RATE).forEach((v, i) => { signal[700 + i] = v * 0.01; });
        for (let i = 2500; i < 2600; i++) signal[i] = 1;
        expect(bestLag(signal, calibrationClick(RATE), 3000)).toBe(700);
    });
});

describe('input latency', () => {
    beforeEach(() => localStorage.clear());

    it('goes by the browser until it is measured or typed in, per input and rate', () => {
        expect(recordingLatency(context(), input('Mic', 'g1', 0.01))).toEqual({ outputMs: 0, inputMs: 15, source: 'estimate' });
        storeInputLatency(input(), RATE, { ms: 12.5, outputMs: 0, source: 'measured' });
        expect(recordingLatency(context(), input())).toEqual({ outputMs: 0, inputMs: 12.5, source: 'measured' });
        expect(recordingLatency(context(), input('Other')).source).toBe('estimate');
        expect(recordingLatency(context(0, 44100), input()).source).toBe('estimate');
        storeInputLatency(input(), RATE, { ms: -2, source: 'manual' });
        expect(recordingLatency(context(), input())).toEqual({ outputMs: 0, inputMs: -2, source: 'manual' });
        storeInputLatency(input(), RATE, null);
        expect(recordingLatency(context(), input()).source).toBe('estimate');
    });

    it('refuses numbers no device has, and reads past a broken store', () => {
        storeInputLatency(input(), RATE, { ms: Number.NaN, source: 'manual' });
        storeInputLatency(input(), RATE, { ms: 1e6, source: 'manual' });
        expect(recordingLatency(context(), input()).source).toBe('estimate');
        localStorage.setItem('hyphon.inputLatency', '{not json');
        expect(recordingLatency(context(), input()).source).toBe('estimate');
    });

    it('holds a measured round trip while the reported output latency only wavers', () => {
        storeInputLatency(input(), RATE, { ms: 10, outputMs: 20, source: 'measured' });
        expect(placementLatencyFrames(context(0.0215), input())).toBe(1440);
        // Another output device.
        expect(placementLatencyFrames(context(0.05), input())).toBe(2880);
    });

    it('places a take by the output latency of now plus the input\'s', () => {
        storeInputLatency(input(), RATE, { ms: 10, outputMs: 20, source: 'measured' });
        expect(placementLatencyFrames(context(0.02), input())).toBe(1440);
        // Safari reports no output latency.
        expect(placementLatencyFrames(context(undefined), input())).toBe(480);
    });
});

describe('calibrateInput', () => {
    function rig(lag: number, gain = 0.2) {
        const starts: number[] = [];
        const node = { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 0 } };
        const ctx = {
            ...context(0.01), currentTime: 1, destination: {}, createGain: () => node,
            createBufferSource: () => ({ connect: vi.fn(), start: (t: number) => { starts.push(Math.round(t * RATE)); } }),
        } as unknown as AudioContext;
        const first = 40000;
        const take = { id: 't', started: Promise.resolve(first), stop: vi.fn(() => Promise.resolve({})), abort: vi.fn(() => Promise.resolve()) };
        const deps = {
            startTake: vi.fn(() => Promise.resolve(take as unknown as TakeSession)),
            decodeTake: vi.fn(() => Promise.resolve({ sampleRate: RATE, channels: [recording(starts.map((s) => s - first), lag, { gain })] })),
        };
        vi.stubGlobal('AudioBuffer', class { copyToChannel() { /* not played */ } });
        return { ctx, take, deps };
    }

    it('gives the input\'s part of the round trip and leaves no file behind', async () => {
        const { ctx, take, deps } = rig(1200);
        const { inputMs, outputMs } = await calibrateInput(ctx, input(), deps);
        expect(outputMs).toBeCloseTo(10, 6);
        expect(inputMs).toBeCloseTo(15, 6);
        expect(take.abort).toHaveBeenCalled();
    });

    it('says what to do when the clicks do not come back', async () => {
        const { ctx, take, deps } = rig(1200, 0);
        await expect(calibrateInput(ctx, input(), deps)).rejects.toThrow('did not come back');
        expect(take.abort).toHaveBeenCalled();
    });
});
