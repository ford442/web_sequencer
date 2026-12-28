import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CC_MIN_INTERVAL_MS, SLIDE_OVERLAP_MS, type NoteGroup } from '../MidiNoteOut';
import { MockMidi } from './mockMidi';

/** The fake context's clock and performance.now() run together: audio s = DOM ms / 1000. */
const context = {
    get currentTime() { return performance.now() / 1000; },
} as BaseAudioContext;

const STEP = 0.125;

function setup() {
    const midi = new MockMidi();
    midi.route('partA', { destination: 'midi', port: 'A' });
    midi.route('bass2', { destination: 'midi', port: 'A' });
    midi.route('kick', { destination: 'midi', port: 'B' });
    midi.out.sync(context);
    return midi;
}

const note = (patch: Partial<NoteGroup> = {}): NoteGroup => ({
    track: 'partA', voice: 'partA', pitches: [60], velocity: 0.5,
    time: performance.now() / 1000 + 0.04, duration: STEP, ...patch,
});

const run = (ms: number) => vi.advanceTimersByTime(ms);

describe('MidiNoteOut', () => {
    beforeEach(() => {
        vi.useFakeTimers({ now: 0 });
        vi.advanceTimersByTime(1000);
    });
    afterEach(() => vi.useRealTimers());

    it('sends a note-on and note-off at the audio times asked, on the route\'s port and channel', () => {
        const midi = setup();
        midi.out.play(note({ time: 1.04 }));
        run(500);
        expect(midi.delivered().map((m) => [m.port, m.data, m.at])).toEqual([
            ['A', [0x90, 60, 64], expect.closeTo(1040, 3)],
            ['A', [0x80, 60, 64], expect.closeTo(1165, 3)],
        ]);
    });

    it('plays a drum track\'s mapped note on channel 10', () => {
        const midi = setup();
        midi.out.play(note({ track: 'kick', voice: 'kick', pitches: [] }));
        run(500);
        expect(midi.noteOns()[0]).toMatchObject({ port: 'B', data: [0x99, 36, 64] });
    });

    it('sends nothing for an internal track or a missing port', () => {
        const midi = setup();
        midi.out.play(note({ track: 'snare', voice: 'snare' }));
        midi.route('partA', { port: 'nowhere' });
        midi.out.play(note());
        expect(midi.sent).toEqual([]);
    });

    it('sends velocities above the accent threshold as 127', () => {
        const midi = setup();
        midi.out.play(note({ pitches: [60], velocity: 100 / 127 }));
        midi.out.play(note({ pitches: [62], velocity: 101 / 127 }));
        midi.route('partA', { accentThreshold: 40 });
        midi.out.play(note({ pitches: [64], velocity: 0.5 }));
        expect(midi.noteOns().map((m) => m.data[2])).toEqual([100, 127, 127]);
    });

    it('overlaps a slide: the next note-on goes out before the previous note-off', () => {
        const midi = setup();
        midi.out.play(note({ pitches: [36] }));
        const next = performance.now() / 1000 + 0.04 + STEP;
        run(STEP * 1000);
        midi.out.play(note({ pitches: [48], time: next, slide: true }));
        run(1000);
        const [on1, on2] = midi.noteOns();
        const off1 = midi.noteOffs().find((m) => m.data[1] === 36)!;
        expect(off1.at - on2.at).toBeCloseTo(SLIDE_OVERLAP_MS, 3);
        expect(on1.at).toBeLessThan(on2.at);
        expect(midi.stuck()).toEqual([]);
    });

    it('does not overlap a note that does not slide', () => {
        const midi = setup();
        midi.out.play(note({ pitches: [36] }));
        const next = performance.now() / 1000 + 0.04 + STEP;
        run(STEP * 1000);
        midi.out.play(note({ pitches: [48], time: next }));
        run(1000);
        expect(midi.noteOffs()[0].at).toBeLessThanOrEqual(midi.noteOns()[1].at);
    });

    it('holds for a coming slide when swing puts it past the note\'s end', () => {
        const midi = setup();
        const t = performance.now() / 1000 + 0.04;
        midi.out.play(note({ pitches: [36], time: t, holdUntil: t + 2 * STEP }));
        // The swung step comes half a step late, and its message 40 ms before that.
        run((STEP * 1.5) * 1000);
        midi.out.play(note({ pitches: [48], time: t + STEP * 1.5, slide: true }));
        run(1000);
        expect(midi.noteOffs()[0].at - midi.noteOns()[1].at).toBeCloseTo(SLIDE_OVERLAP_MS, 3);
    });

    it('releases a held note on time when the slid note never comes', () => {
        const midi = setup();
        const t = performance.now() / 1000 + 0.04;
        midi.out.play(note({ time: t, holdUntil: t + 2 * STEP }));
        run(1000);
        expect(midi.noteOffs()[0].at).toBeCloseTo((t + 2 * STEP) * 1000, 3);
        expect(midi.stuck()).toEqual([]);
    });

    it('ties a slide to the same pitch', () => {
        const midi = setup();
        const t = performance.now() / 1000 + 0.04;
        midi.out.play(note({ time: t }));
        run(STEP * 1000);
        midi.out.play(note({ time: t + STEP, slide: true }));
        run(1000);
        expect(midi.noteOns()).toHaveLength(1);
        expect(midi.noteOffs()).toHaveLength(1);
        expect(midi.noteOffs()[0].at).toBeCloseTo((t + 2 * STEP) * 1000, 3);
    });

    it('ends a sounding note before the same pitch starts again', () => {
        const midi = setup();
        const t = performance.now() / 1000 + 0.04;
        midi.out.play(note({ time: t, duration: 4 * STEP }));
        midi.out.play(note({ time: t + STEP }));
        run(2000);
        expect(midi.delivered().map((m) => m.data[0] & 0xf0)).toEqual([0x90, 0x80, 0x90, 0x80]);
    });

    it('releases a muted track after its pending note-on, then All Notes Off', () => {
        const midi = setup();
        midi.out.play(note({ duration: 2 }));
        midi.out.releaseTrack('partA');
        run(100);
        const [on, off, all] = midi.delivered();
        expect(off.data).toEqual([0x80, 60, 64]);
        expect(off.at).toBeGreaterThan(on.at);
        expect(all.data).toEqual([0xb0, 123, 0]);
        expect(midi.stuck()).toEqual([]);
    });

    it('leaves All Notes Off unsent while another track sounds on the channel', () => {
        const midi = setup();
        midi.route('bass2', { channel: 1 });
        midi.out.play(note({ duration: 2 }));
        midi.out.play(note({ track: 'bass2', voice: 'bass2', pitches: [36], duration: 2 }));
        midi.out.releaseTrack('partA');
        expect(midi.sent.filter((m) => m.data[1] === 123)).toEqual([]);
    });

    it('releases on the old port and channel when a track is retargeted', () => {
        const midi = setup();
        midi.out.play(note({ duration: 2 }));
        run(100);
        midi.route('partA', { port: 'B', channel: 5 });
        expect(midi.noteOffs()).toMatchObject([{ port: 'A', data: [0x80, 60, 64] }]);
    });

    it('releases what sounds when the track\'s pattern changes, at the new step', () => {
        const midi = setup();
        const t = performance.now() / 1000 + 0.04;
        midi.out.setSource('partA', 'live:0', t);
        midi.out.play(note({ time: t, duration: 16 * STEP }));
        run(STEP * 1000);
        midi.out.setSource('partA', 'live:1', t + STEP);
        run(100);
        expect(midi.noteOffs()[0].at).toBeCloseTo((t + STEP) * 1000, 3);
    });

    it('sends the owed note-off when an unplugged port comes back', () => {
        const midi = setup();
        midi.out.play(note({ duration: 2 }));
        run(100);
        midi.unplug('A');
        run(5000);
        midi.plug('A');
        expect(midi.stuck()).toEqual([]);
    });

    // CI's counterexample (seed -731967199): the note-off of a muted track was
    // still queued in the browser when the cable was pulled, and was lost with it.
    it('mute then unplug: the note-off still reaches the port when it comes back', () => {
        const midi = setup();
        midi.route('kick', { port: 'A', channel: 1 });
        midi.out.play(note({ track: 'kick', voice: 'kick', time: performance.now() / 1000, duration: 0.001 }));
        midi.out.releaseTrack('kick');
        midi.unplug('A');
        run(100);
        midi.plug('A');
        expect(midi.stuck()).toEqual([]);
        run(100);
        expect(midi.out.soundingCount).toBe(0);
    });

    it('stop then unplug: the note-offs still reach the port when it comes back', () => {
        const midi = setup();
        midi.out.play(note({ time: performance.now() / 1000, duration: 2 }));
        midi.out.stopAll();
        midi.unplug('A');
        run(100);
        midi.plug('A');
        expect(midi.stuck()).toEqual([]);
    });

    it('pattern change then unplug: a note-off queued ahead is not lost', () => {
        const midi = setup();
        const t = performance.now() / 1000;
        midi.out.setSource('partA', 'live:0', t);
        midi.out.play(note({ time: t, duration: 16 * STEP }));
        midi.out.setSource('partA', 'live:1', t + STEP);
        run(STEP * 500);
        midi.unplug('A');
        run(100);
        midi.plug('A');
        expect(midi.stuck()).toEqual([]);
    });

    // Found by a 200 000-run search of the property: both note-ons reached the
    // device, and one owed note-off was not enough.
    it('owes a note-off for each note-on when the same pitch was queued twice', () => {
        const midi = setup();
        const t = performance.now() / 1000;
        midi.out.play(note({ time: t, duration: 0.001 }));
        midi.out.panic();
        midi.out.play(note({ time: t, duration: 0.001 }));
        midi.unplug('A');
        midi.plug('A');
        expect(midi.stuck()).toEqual([]);
    });

    it('sends notes offs before the tab closes, including for notes not yet started', () => {
        const midi = setup();
        midi.out.play(note({ duration: 2 }));
        midi.out.unload();
        expect(midi.stuck()).toEqual([]);
    });

    it('sends an immediate note-off before the tab closes for a muted note whose off is still queued', () => {
        const midi = setup();
        midi.out.play(note({ duration: 2 }));
        midi.out.releaseTrack('partA');
        midi.out.unload();
        const immediate = midi.sent.filter((m) => (m.data[0] & 0xf0) === 0x80 && m.at === performance.now());
        expect(immediate.map((m) => m.data[1])).toEqual([60]);
    });

    it('PANIC sends All Notes Off on every channel of every output', () => {
        const midi = setup();
        midi.out.panic();
        for (const port of ['A', 'B']) {
            expect(midi.sent.filter((m) => m.port === port && m.data[1] === 123)).toHaveLength(16);
        }
    });

    it('delays everything sent to a port by its offset', () => {
        const midi = setup();
        midi.delays.A = 30;
        midi.out.play(note({ time: 1.04 }));
        run(500);
        expect(midi.noteOns()[0].at).toBeCloseTo(1070, 3);
        expect(midi.noteOffs()[0].at).toBeCloseTo(1195, 3);
    });

    it('sends a note-off early enough in a hidden tab to survive timer throttling', () => {
        const midi = setup();
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        midi.out.play(note());
        expect(midi.noteOffs()).toHaveLength(1);
        visibility.mockRestore();
    });

    describe('CC out', () => {
        const ccs = (midi: MockMidi) => midi.delivered().filter((m) => (m.data[0] & 0xf0) === 0xb0);

        function mapped() {
            const midi = setup();
            midi.route('partA', { ccs: [{ param: 'filterCutoff', cc: 74 }] });
            midi.route('bass2', { ccs: [{ param: 'filterCutoff', cc: 74 }] });
            return midi;
        }

        it('sends a mapped parameter only, and only on change', () => {
            const midi = mapped();
            midi.out.cc('partA', 'filterCutoff', 0.5);
            run(100);
            midi.out.cc('partA', 'filterCutoff', 0.5);
            midi.out.cc('partA', 'volume', 0.5);
            expect(ccs(midi).map((m) => m.data)).toEqual([[0xb0, 74, 64]]);
        });

        it('limits the rate and still delivers the last value', () => {
            const midi = mapped();
            for (let i = 0; i <= 100; i++) {
                midi.out.cc('partA', 'filterCutoff', i / 100);
                run(1);
            }
            run(200);
            const sent = ccs(midi);
            expect(sent.length).toBeLessThanOrEqual(100 / CC_MIN_INTERVAL_MS + 2);
            expect(sent[sent.length - 1].data[2]).toBe(127);
        });

        it('knows the BASS 2 knob ids', () => {
            const midi = mapped();
            midi.out.cc('bass2', 'cutoff', 1);
            expect(ccs(midi)[0].data).toEqual([0xb2, 74, 127]);
        });
    });
});
