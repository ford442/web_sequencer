import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InternalClockAdapter } from '@/midi/clock/InternalClockAdapter';
import { TransportClockController, transportClockController } from '@/midi/clock/TransportClockController';
import { transportMixStore } from '@/stores/transportMixStore';
import { Metronome } from '../metronome';
import { METRONOME_STORAGE_KEY, metronomeSettings, parseMetronomeSettings, updateMetronome } from '../settings';

interface FakeSource {
    buffer: unknown;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onended: (() => void) | null;
}

function fakeContext() {
    const sources: FakeSource[] = [];
    const gain = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    const context = {
        currentTime: 1,
        sampleRate: 48_000,
        baseLatency: 0,
        outputLatency: 0,
        destination: { name: 'destination' },
        createGain: () => gain,
        createBuffer: (_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) }),
        createBufferSource: () => {
            const source: FakeSource & { connect: () => void; disconnect: () => void } = {
                buffer: null, start: vi.fn(), stop: vi.fn(), onended: null, connect: () => {}, disconnect: () => {},
            };
            sources.push(source);
            return source;
        },
    };
    return { context: context as unknown as AudioContext, gain, sources, starts: () => sources.map((s) => s.start.mock.calls[0][0] as number) };
}

let metronome: Metronome;
let fake: ReturnType<typeof fakeContext>;

beforeEach(() => {
    localStorage.clear();
    metronomeSettings.set(parseMetronomeSettings(null));
    transportMixStore.reset();
    metronome = new Metronome();
    fake = fakeContext();
    metronome.attach(fake.context);
});
afterEach(() => metronome.detach());

const bar = () => {
    for (let step = 0; step < 16; step++) metronome.onStep(step, step, 1 + step * 0.125);
};

describe('Metronome', () => {
    it('goes straight to the output with its own level, or wherever it is sent', () => {
        // An idle metronome makes no nodes.
        expect(fake.gain.connect).not.toHaveBeenCalled();
        updateMetronome({ mode: 'always' });
        bar();
        expect(fake.gain.connect).toHaveBeenCalledExactlyOnceWith(fake.context.destination);
        updateMetronome({ level: 0.2 });
        expect(fake.gain.gain.value).toBe(0.2);
        const cue = {} as AudioNode;
        metronome.setOutput(cue);
        expect(fake.gain.disconnect).toHaveBeenCalled();
        expect(fake.gain.connect).toHaveBeenLastCalledWith(cue);
    });

    it('clicks only while something records, always, or never', () => {
        bar();
        expect(fake.starts()).toEqual([]);
        metronome.setRecording('notes', true);
        bar();
        expect(fake.starts()).toEqual([1, 1.5, 2, 2.5]);
        metronome.setRecording('notes', false);
        updateMetronome({ mode: 'always' });
        bar();
        expect(fake.starts()).toHaveLength(8);
        updateMetronome({ mode: 'off' });
        metronome.setRecording('notes', true);
        bar();
        expect(fake.starts()).toHaveLength(8);
    });

    it('asks for a count-in only before a recording, also with the click off', () => {
        updateMetronome({ mode: 'off', countInBars: 2 });
        expect(metronome.leadInSeconds()).toBe(0);
        metronome.setRecording('audio', true);
        expect(metronome.leadInSeconds()).toBe(4);
        expect(metronome.leadInSeconds(1)).toBe(2);
        updateMetronome({ countInBars: 0 });
        expect(metronome.leadInSeconds()).toBe(0);
    });

    it('counts the bars before a planned start, and stops counting on STOP', () => {
        // What the controller tells its listeners as it plans a start.
        const listeners = (transportClockController as unknown as { plannedStartListeners: Set<(s: object) => void> }).plannedStartListeners;
        for (const cb of listeners) cb({ audioTime: 3.1, absStep: 0, leadInSec: 2 });
        expect(fake.starts().map((s) => Number(s.toFixed(6)))).toEqual([1.1, 1.6, 2.1, 2.6]);
        transportClockController.stop();
        for (const source of fake.sources) expect(source.stop).toHaveBeenCalledOnce();
    });
});

describe('the start request', () => {
    // The plan is asked for by hand below; no clock worklet is loaded.
    beforeEach(() => void vi.spyOn(InternalClockAdapter.prototype, 'start').mockImplementation(() => {}));
    afterEach(() => vi.restoreAllMocks());

    const planned = (controller: TransportClockController, context: AudioContext) =>
        (controller as unknown as { planStart(context: AudioContext): { audioTime: number; absStep: number } | null }).planStart(context);

    it('starts at step 0 right away when nobody asks for more', () => {
        const controller = new TransportClockController();
        controller.setContext(fake.context);
        controller.start();
        expect(planned(controller, fake.context)).toBeNull();
        controller.dispose();
    });

    it('leaves the first step its lookahead when what plays cannot start late', () => {
        const controller = new TransportClockController();
        controller.setContext(fake.context);
        controller.setStartRequester(() => ({ absStep: 0, leadInSec: 0, onTime: true }));
        controller.start();
        const start = planned(controller, fake.context)!;
        expect(start.absStep).toBe(0);
        expect(start.audioTime).toBeGreaterThan(1.04);
        expect(start.audioTime).toBeLessThan(1.2);
        controller.dispose();
    });

    it('leaves the count-in before the step asked for, once', () => {
        const controller = new TransportClockController();
        controller.setContext(fake.context);
        const starts: object[] = [];
        controller.onPlannedStart((start) => starts.push(start));
        controller.setStartRequester(() => ({ absStep: 32, leadInSec: 2 }));
        controller.start();
        const first = planned(controller, fake.context)!;
        expect(first.absStep).toBe(32);
        expect(first.audioTime).toBeGreaterThan(3);
        expect(first.audioTime).toBeLessThan(3.2);
        expect(controller.startStep).toBe(32);
        // The clock worklet never answered and the start is planned again: nobody counts twice.
        const again = planned(controller, fake.context)!;
        expect(again.absStep).toBe(32);
        expect(again.audioTime).toBeLessThan(1.2);
        expect(starts).toHaveLength(2);
        controller.dispose();
    });
});

describe('metronome settings', () => {
    it('are kept in this browser, and read back defensively', () => {
        updateMetronome({ countInBars: 4 });
        expect(JSON.parse(localStorage.getItem(METRONOME_STORAGE_KEY)!)).toMatchObject({ countInBars: 4 });
        expect(parseMetronomeSettings({ mode: 'loud', countInBars: 3, level: 9 })).toEqual(parseMetronomeSettings(null));
        expect(parseMetronomeSettings({ mode: 'off', countInBars: 0, level: 0 })).toEqual({ mode: 'off', countInBars: 0, level: 0 });
    });
});
