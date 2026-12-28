/**
 * After any run of playing, stopping, muting, editing routes and pulling
 * cables, every note-on a device got has a note-off (#1798).
 */

import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockMidi } from './mockMidi';

const context = { get currentTime() { return performance.now() / 1000; } } as BaseAudioContext;
const TRACKS = ['partA', 'partB', 'kick', 'sampler'] as const;

const track = fc.constantFrom(...TRACKS);
const port = fc.constantFrom('A', 'B');

const op = fc.oneof(
    { weight: 8, arbitrary: fc.record({
        kind: fc.constant('play' as const),
        track,
        bank: fc.integer({ min: 0, max: 1 }),
        pitches: fc.array(fc.integer({ min: 60, max: 63 }), { minLength: 1, maxLength: 3 }),
        ahead: fc.integer({ min: -20, max: 150 }),
        ms: fc.integer({ min: 1, max: 600 }),
        slide: fc.boolean(),
        hold: fc.boolean(),
    }) },
    { weight: 6, arbitrary: fc.record({ kind: fc.constant('wait' as const), ms: fc.integer({ min: 0, max: 300 }) }) },
    fc.record({ kind: fc.constant('stop' as const) }),
    fc.record({ kind: fc.constant('panic' as const) }),
    fc.record({ kind: fc.constant('mute' as const), track }),
    fc.record({ kind: fc.constant('pattern' as const), track, slot: fc.integer({ min: 0, max: 2 }) }),
    fc.record({
        kind: fc.constant('route' as const),
        track,
        destination: fc.constantFrom('internal' as const, 'midi' as const, 'both' as const),
        port,
        channel: fc.integer({ min: 1, max: 2 }),
    }),
    fc.record({ kind: fc.constant('delay' as const), port, ms: fc.integer({ min: 0, max: 100 }) }),
    fc.record({ kind: fc.constant('unplug' as const), port }),
    fc.record({ kind: fc.constant('plug' as const), port }),
    fc.record({ kind: fc.constant('hidden' as const), hidden: fc.boolean() }),
);

describe('MidiNoteOut: no stuck notes', () => {
    beforeEach(() => {
        vi.useFakeTimers({ now: 0 });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    /** `seed` absent: a new one each run, so the suite keeps searching. */
    function check(seed?: number): void {
        let hidden = false;
        vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'));
        let notes = 0;

        fc.assert(
            fc.property(fc.array(op, { maxLength: 60 }), fc.boolean(), (ops, endWithStop) => {
                vi.advanceTimersByTime(10_000);
                hidden = false;
                const midi = new MockMidi();
                for (const t of TRACKS) midi.route(t, { destination: 'midi', port: 'A', channel: 1 });
                midi.out.sync(context);

                for (const o of ops) {
                    const now = performance.now() / 1000;
                    switch (o.kind) {
                        case 'play': {
                            const time = now + o.ahead / 1000;
                            midi.out.sync(context);
                            midi.out.play({
                                track: o.track,
                                voice: o.track === 'sampler' ? `sampler:${o.bank}` : o.track,
                                pitches: o.pitches,
                                velocity: 0.7,
                                time,
                                duration: o.ms / 1000,
                                slide: o.slide,
                                holdUntil: o.hold ? time + o.ms / 1000 + 0.125 : undefined,
                            });
                            break;
                        }
                        case 'wait': vi.advanceTimersByTime(o.ms); break;
                        case 'stop': midi.out.stopAll(); break;
                        case 'panic': midi.out.panic(); break;
                        case 'mute': midi.out.releaseTrack(o.track); break;
                        case 'pattern': midi.out.setSource(o.track, `live:${o.slot}`, now + 0.04); break;
                        case 'route': midi.route(o.track, { destination: o.destination, port: o.port, channel: o.channel }); break;
                        case 'delay': midi.delays[o.port] = o.ms; break;
                        case 'unplug': midi.unplug(o.port); break;
                        case 'plug': midi.plug(o.port); break;
                        case 'hidden': hidden = o.hidden; midi.out.pump(); break;
                    }
                }

                // Either the transport stops, or the notes are simply left to run out.
                if (endWithStop) midi.out.stopAll();
                midi.plug('A');
                midi.plug('B');
                vi.advanceTimersByTime(5_000);

                notes += midi.noteOns().length;
                expect(midi.stuck()).toEqual([]);
                expect(midi.out.soundingCount).toBe(0);
            }),
            { numRuns: 500, seed },
        );
        // The runs did play something.
        expect(notes).toBeGreaterThan(500);
    }

    it('every note-on has a note-off', () => check());

    // Fixed runs, the same on every machine. -731967199 is the one that failed CI
    // on mute then unplug.
    it.each([-731967199, 1798, 1, 42])('every note-on has a note-off (seed %i)', (seed) => check(seed));
});
