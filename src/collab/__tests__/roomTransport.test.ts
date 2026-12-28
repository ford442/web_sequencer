/**
 * Browsers playing one room, in simulated time: each has its own
 * `performance.now()` origin, its own AudioContext and its own output latency.
 * What is compared is when a step would be heard, on the one clock they do
 * not know.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { ClockStart, StartPlanner, StartRequest, StepCallback } from '@/midi/clock/types';
import type { RoomRole } from '../providers/webrtc/roomKeys';
import { START_LEAD_MS, RoomTransport, TRANSPORT_MAP } from '../room/roomTransport';
import type { RoomRun } from '../room/roomRun';
import { CLICK_BPM, CLICK_TEMPO_MAP, expectedStepSeconds } from '@/arrangement/__tests__/clickTrack';
import { createArrangement, placeClip } from '@/arrangement/model';
import { SongClock, type PlayedSong } from '@/midi/clock/songClock';
import { arrangementStore } from '@/stores/songRecordStore';
import { tempoMapStore } from '@/stores/tempoMapStore';
import { transportMixStore } from '@/stores/transportMixStore';
import type { SongTempoMap } from '@/types/song';

/** True time, in milliseconds. */
let t = 0;
let browsers: Browser[] = [];
const REMOTE = 'remote';

class Browser {
    readonly doc = new Y.Doc();
    readonly role: RoomRole;
    readonly origin: number;
    /** AudioContext time minus true time, in seconds. Jumps while the audio starts up. */
    audioOrigin: number;
    readonly latency: number;
    linked = new Set<Browser>();
    clockKnown = true;
    ready = true;
    slave = false;
    /** What PLAY asks for here. */
    request: StartRequest = { absStep: 0, leadInSec: 0 };
    playing = false;
    started: { heardAt: number; step: number }[] = [];
    /** Runs its clock: 16ths at 120 BPM, each announced 55 ms ahead. */
    live = false;
    steps: { step: number; heardAt: number }[] = [];
    nudges: number[] = [];
    private next = { audioTime: 0, step: 0 };
    meter = { tempo: 120, swing: 50, timeSignature: [4, 4] as [number, number] };
    /** The song PLAY plays here, when its tempo changes (#1828). */
    song: PlayedSong | null = null;
    transport!: RoomTransport;
    private planner: StartPlanner | null = null;
    private onStep: StepCallback = () => {};
    private songListener = () => {};
    private roomListener = () => {};

    constructor(role: RoomRole = 'editor') {
        const n = browsers.length;
        this.role = role;
        this.origin = 1_000_000 * (n + 1) + 0.123 * n;
        this.audioOrigin = 37 * n;
        this.latency = 0.01 + 0.04 * n;
        browsers.push(this);
    }

    enter(): this {
        const context = () => this.context;
        this.transport = new RoomTransport({
            doc: this.doc,
            provider: {
                role: this.role,
                now: () => this.now(),
                clockOffset: (id) => {
                    const other = [...this.linked].find((b) => b.doc.clientID === id);
                    return other && this.clockKnown ? other.origin - this.origin : null;
                },
                peers: () => [...this.linked].map((b) => b.doc.clientID),
                subscribe: (listener) => {
                    this.roomListener = listener;
                    return () => {};
                },
            },
            clock: {
                setStartPlanner: (planner) => {
                    this.planner = planner;
                },
                replan: () => {
                    if (this.playing) this.startClock();
                },
                nudge: (seconds) => {
                    this.nudges.push(seconds * 1000);
                    this.next.audioTime += seconds;
                },
                onStep: (cb) => {
                    this.onStep = cb;
                    return () => {};
                },
                isSlaveMode: () => this.slave,
                get audioContext() {
                    return context();
                },
            },
            song: {
                read: () => this.meter,
                played: () => this.song,
                subscribe: (listener) => {
                    this.songListener = listener;
                    return () => {};
                },
            },
            setPlaying: (playing) => this.setPlaying(playing),
            canPlay: () => this.ready,
            playing: this.playing,
        });
        return this;
    }

    now = () => t + this.origin;

    /** The app: PLAY and STOP, by whoever. */
    setPlaying(playing: boolean): void {
        if (playing === this.playing) return;
        this.playing = playing;
        this.transport.appPlaying(playing);
        if (playing) this.startClock();
    }

    setMeter(meter: Partial<Browser['meter']>): void {
        this.meter = { ...this.meter, ...meter };
        this.songListener();
    }

    /** `absStep` of our clock is heard at true time `heardAt`. */
    step(absStep: number, heardAt: number): void {
        this.onStep(absStep % 32, (heardAt / 1000) + this.audioOrigin, absStep);
    }

    tick(): void {
        while (this.live && this.playing && this.next.audioTime <= this.context.currentTime + 0.055) {
            const { audioTime, step } = this.next;
            this.steps.push({ step, heardAt: (audioTime - this.audioOrigin) * 1000 });
            this.next = { audioTime: audioTime + this.stepSeconds(step), step: step + 1 };
            this.onStep(step % 32, audioTime, step);
        }
    }

    private stepSeconds(step: number): number {
        if (!this.song) return 0.125;
        const walk = this.song.walkFrom(step, this.song.stepAt(step));
        const from = walk.seconds;
        walk.advance();
        return walk.seconds - from;
    }

    get last() {
        return this.started.at(-1);
    }

    notifyRoom(): void {
        this.roomListener();
    }

    /** `currentTime` is ahead of what is heard by the latency. */
    private readonly context = ((browser: Browser) => ({
        get currentTime() {
            return t / 1000 + browser.audioOrigin + browser.latency;
        },
        sampleRate: 48_000,
        get outputLatency() {
            return browser.latency;
        },
        getOutputTimestamp: () => ({ contextTime: t / 1000 + browser.audioOrigin, performanceTime: browser.now() }),
    }) as unknown as AudioContext)(this);

    private startClock(): void {
        const start: ClockStart | null = this.planner?.(this.context, this.request) ?? null;
        const audioTime = start?.audioTime ?? t / 1000 + this.latency + this.audioOrigin;
        const next = (this.next = { audioTime, step: start?.absStep ?? 0 });
        const heardAt = () => (next.audioTime - this.audioOrigin) * 1000;
        this.started.push({
            step: start?.absStep ?? 0,
            get heardAt() {
                return heardAt();
            },
        });
    }
}

function link(a: Browser, b: Browser): void {
    a.linked.add(b);
    b.linked.add(a);
    for (const [from, to] of [[a, b], [b, a]]) {
        Y.applyUpdate(to.doc, Y.encodeStateAsUpdate(from.doc), REMOTE);
        from.doc.on('update', (update: Uint8Array, origin: unknown) => {
            // 30 ms on the way.
            if (origin !== REMOTE && from.linked.has(to)) setTimeout(() => Y.applyUpdate(to.doc, update, REMOTE), 30);
        });
    }
    a.notifyRoom();
    b.notifyRoom();
}

function unlink(a: Browser, b: Browser): void {
    a.linked.delete(b);
    b.linked.delete(a);
    a.notifyRoom();
    b.notifyRoom();
}

function pass(ms: number): void {
    for (let i = 0; i < ms; i++) {
        t += 1;
        vi.advanceTimersByTime(1);
        browsers.forEach((b) => b.tick());
    }
}

const runOf = (b: Browser) => b.doc.getMap(TRANSPORT_MAP).get('run') as RoomRun;

beforeEach(() => {
    vi.useFakeTimers();
    t = 5000;
});
afterEach(() => {
    browsers.forEach((b) => b.transport?.destroy());
    browsers = [];
    vi.useRealTimers();
});

describe('RoomTransport', () => {
    it('PLAY in one browser starts all of them on one instant, STOP stops them', () => {
        const [a, b, c] = [new Browser().enter(), new Browser().enter(), new Browser('viewer').enter()];
        link(a, b);
        link(a, c);
        link(b, c);
        a.setPlaying(true);
        expect(b.playing).toBe(false);
        pass(50);
        expect([b.playing, c.playing]).toEqual([true, true]);
        for (const x of [a, b, c]) {
            expect(x.started).toHaveLength(1);
            expect(x.last!.step).toBe(0);
            expect(x.last!.heardAt).toBeCloseTo(5000 + START_LEAD_MS, 3);
            expect(x.transport.getSnapshot()).toEqual({ follow: true, roomPlaying: true });
        }
        pass(3000);
        b.setPlaying(false);
        pass(50);
        expect([a.playing, c.playing]).toEqual([false, false]);
        expect(c.transport.getSnapshot().roomPlaying).toBe(false);
        // Nobody answered the stop with another one, or a start.
        pass(1000);
        expect(browsers.map((x) => x.started.length)).toEqual([1, 1, 1]);
    });

    it('alone in the room, PLAY does not wait', () => {
        const a = new Browser().enter();
        a.setPlaying(true);
        expect(a.last!.heardAt - t).toBeLessThan(150);
        expect(runOf(a)).toMatchObject({ playing: true, anchorStep: 0, tempo: 120, stepsPerBar: 16 });
    });

    it('the room waits for a count-in and begins at the step it leads to (#1812)', () => {
        const [a, b] = [new Browser().enter(), new Browser().enter()];
        link(a, b);
        // Four bars at 60 BPM: far past what a start in the room is otherwise believed to be ahead.
        a.setMeter({ tempo: 60 });
        b.setMeter({ tempo: 60 });
        a.request = { absStep: 32, leadInSec: 16 };
        // B records too, but this is not B's start.
        b.request = { absStep: 0, leadInSec: 16 };
        a.setPlaying(true);
        pass(1000);
        for (const x of [a, b]) {
            expect(x.playing).toBe(true);
            expect(x.last!.step).toBe(32);
            expect(x.last!.heardAt).toBeCloseTo(5000 + START_LEAD_MS + 16_000, 3);
        }
    });

    it('whoever joins later comes in on the next bar they can make in time, at the step the others are on', () => {
        const a = new Browser().enter();
        a.setMeter({ tempo: 100, swing: 62 });
        a.setPlaying(true);
        const { heardAt } = a.last!;
        pass(6500);
        const b = new Browser().enter();
        link(a, b);
        pass(300);
        const bar = 16 * 150;
        expect(b.playing).toBe(true);
        expect(b.last!.step).toBe(48);
        expect(b.last!.heardAt).toBeCloseTo(heardAt + 3 * bar, 3);
    });

    it('waits for the other clock before it follows', () => {
        const a = new Browser().enter();
        a.setPlaying(true);
        pass(500);
        const b = new Browser().enter();
        b.clockKnown = false;
        link(a, b);
        pass(1000);
        expect(b.playing).toBe(false);
        // PLAY now would be a run of its own, against the room's: it waits too.
        b.setPlaying(true);
        pass(300);
        expect(runOf(a).by).toBe(a.doc.clientID);
        b.clockKnown = true;
        pass(300);
        expect(b.last!.step % 16).toBe(0);
        expect((b.last!.heardAt - a.last!.heardAt) % 2000).toBeCloseTo(0, 3);
    });

    it('somebody whose audio has only just started waits until its timing is even', () => {
        const a = new Browser().enter();
        a.setPlaying(true);
        pass(4300);
        const b = new Browser();
        b.audioOrigin = -t / 1000;
        b.enter();
        link(a, b);
        pass(300);
        b.audioOrigin += 0.03;
        pass(300);
        b.audioOrigin -= 0.05;
        expect(b.started).toEqual([]);
        pass(1200);
        expect(b.started).toHaveLength(1);
        const { step, heardAt } = b.last!;
        expect(step % 16).toBe(0);
        // 120 BPM: a step is 125 ms.
        expect(heardAt).toBeCloseTo(a.last!.heardAt + step * 125, 3);
    });

    describe('staying on the run', () => {
        /** A plays; B has joined and is about to start, or has been playing for a while. */
        const join = (ms: number) => {
            const [a, b] = [new Browser().enter(), new Browser().enter()];
            a.live = b.live = true;
            a.setPlaying(true);
            pass(3000);
            link(a, b);
            pass(ms);
            // From here on: joining may plan more than once, as A times the run anew for B.
            b.started = [];
            b.nudges = [];
            return { a, b, off: () => b.steps.at(-1)!.heardAt - (a.started[0].heardAt + b.steps.at(-1)!.step * 125) };
        };

        it('a start that was planned moves when the output skips before it', () => {
            const { b, off } = join(50);
            expect(b.steps).toEqual([]);
            b.audioOrigin -= 0.01;
            while (b.steps.length === 0) pass(1);
            expect(off()).toBeCloseTo(0, 3);
            expect(b.nudges).toHaveLength(1);
        });

        it('a steady error is taken back in small moves, a large one by coming in again on a bar', () => {
            const { b, off } = join(5000);
            expect(b.nudges).toEqual([]);
            b.audioOrigin -= 0.04;
            pass(200);
            expect(off()).toBeCloseTo(40, 3);
            pass(4000);
            expect(Math.abs(off())).toBeLessThan(3);
            expect(b.nudges.map(Math.round)).toEqual([-15, -15, -10]);
            expect(b.started).toEqual([]);
            b.audioOrigin -= 0.3;
            pass(4000);
            expect(off()).toBeCloseTo(0, 3);
            expect(b.started).toHaveLength(1);
        });

        it('leaves small errors, unsteady ones, and somebody who plays alone', () => {
            const { a, b } = join(5000);
            b.audioOrigin -= 0.002;
            pass(2000);
            for (let i = 0; i < 40; i++) {
                b.audioOrigin += i % 2 ? 0.02 : -0.02;
                pass(125);
            }
            unlink(a, b);
            a.audioOrigin -= 0.04;
            pass(2000);
            expect([a.nudges, b.nudges, a.started.length, b.started.length]).toEqual([[], [], 1, 0]);
        });
    });

    it('does not start the audio of somebody who has not, but PLAY joins the run', () => {
        const [a, b] = [new Browser().enter(), new Browser().enter()];
        b.ready = false;
        link(a, b);
        a.setPlaying(true);
        pass(1000);
        expect(b.playing).toBe(false);
        expect(b.transport.getSnapshot().roomPlaying).toBe(true);
        b.setPlaying(true);
        expect(b.last).toMatchObject({ step: 16 });
        expect(runOf(b).by).toBe(a.doc.clientID);
    });

    it('two PLAYs at once end up on one run', () => {
        const [a, b] = [new Browser().enter(), new Browser().enter()];
        link(a, b);
        a.setPlaying(true);
        b.setPlaying(true);
        pass(200);
        expect(runOf(a)).toEqual(runOf(b));
        expect(a.last!.heardAt).toBeCloseTo(b.last!.heardAt, 3);
        expect(a.last!.step).toBe(b.last!.step);
        expect([a.playing, b.playing]).toEqual([true, true]);
    });

    it('a viewer cannot start or stop the room, and STOP is theirs alone', () => {
        const [a, v] = [new Browser().enter(), new Browser('viewer').enter()];
        link(a, v);
        v.setPlaying(true);
        pass(100);
        expect(runOf(v)).toBeUndefined();
        expect(a.playing).toBe(false);
        v.setPlaying(false);
        a.setPlaying(true);
        pass(100);
        expect(v.playing).toBe(true);
        v.setPlaying(false);
        // The run changes, and does not pull them back in.
        a.setMeter({ tempo: 130 });
        pass(600);
        a.step(8, t);
        pass(100);
        expect(runOf(v).tempo).toBe(130);
        expect([a.playing, v.playing]).toEqual([true, false]);
        // The next PLAY does.
        a.setPlaying(false);
        pass(100);
        a.setPlaying(true);
        pass(100);
        expect(v.playing).toBe(true);
    });

    it('after a tempo change the run is written again from what is playing', () => {
        const a = new Browser().enter();
        a.setPlaying(true);
        const { heardAt } = a.last!;
        pass(1000);
        a.setMeter({ tempo: 121 });
        a.setMeter({ tempo: 122 });
        a.step(8, heardAt + 1000);
        expect(runOf(a).tempo).toBe(120);
        pass(600);
        const at = heardAt + 1600;
        a.step(13, at);
        expect(runOf(a)).toMatchObject({ tempo: 122, anchorStep: 13 });
        const b = new Browser().enter();
        link(a, b);
        pass(100);
        expect(b.last!.step).toBe(16);
        expect(b.last!.heardAt).toBeCloseTo(at + 3 * (15_000 / 122), 3);
    });

    it('when the browser the run is timed on leaves, one that plays takes over', () => {
        const [a, b] = [new Browser().enter(), new Browser().enter()];
        link(a, b);
        a.setPlaying(true);
        pass(500);
        const first = b.last!.heardAt;
        unlink(a, b);
        a.transport.destroy();
        pass(100);
        b.step(8, first + 1000);
        expect(runOf(b)).toMatchObject({ playing: true, by: b.doc.clientID, anchorStep: 8 });
        const c = new Browser().enter();
        link(b, c);
        pass(200);
        expect(c.last!.step).toBe(16);
        expect(c.last!.heardAt).toBeCloseTo(first + 2000, 3);
    });

    it('a song that was playing before it was shared is heard by whoever joins, without a restart', () => {
        const a = new Browser();
        a.playing = true;
        a.enter();
        expect(a.transport.getSnapshot().roomPlaying).toBe(false);
        a.step(21, t + 40);
        expect(runOf(a)).toMatchObject({ playing: true, anchorStep: 21 });
        expect(a.transport.getSnapshot().roomPlaying).toBe(true);
        expect(a.started).toHaveLength(0);
        a.step(22, t + 165);
        expect(runOf(a)).toMatchObject({ anchorStep: 21 });
        const b = new Browser().enter();
        const at = t + 40;
        link(a, b);
        pass(100);
        expect(b.last!.step).toBe(32);
        expect(b.last!.heardAt).toBeCloseTo(at + 11 * 125, 3);
        a.setPlaying(false);
        pass(100);
        expect(b.playing).toBe(false);
    });

    it('ignores a run left in the doc by somebody long gone', () => {
        const a = new Browser();
        a.doc.getMap(TRANSPORT_MAP).set('run', {
            id: 'old', playing: true, tempo: 90, swing: 50, stepsPerBar: 16, anchorStep: 0, anchorAt: 1, by: 12345,
        });
        a.enter();
        expect(a.playing).toBe(false);
        expect(a.transport.getSnapshot().roomPlaying).toBe(false);
        a.setPlaying(true);
        expect(runOf(a)).toMatchObject({ tempo: 120, by: a.doc.clientID });
    });

    it('a browser that does not follow, or runs on MIDI clock, is on its own', () => {
        const [a, b, c] = [new Browser().enter(), new Browser().enter(), new Browser().enter()];
        b.transport.setFollow(false);
        c.slave = true;
        link(a, b);
        link(a, c);
        a.setPlaying(true);
        pass(100);
        expect([b.playing, c.playing]).toEqual([false, false]);
        b.setPlaying(true);
        b.setPlaying(false);
        pass(100);
        expect(a.playing).toBe(true);
        b.transport.setFollow(true);
        pass(10);
        expect(b.playing).toBe(true);
        expect((b.last!.heardAt - a.last!.heardAt) % 2000).toBeCloseTo(0, 3);
    });

    it.each<[string, unknown]>([
        ['a word', 'play'],
        ['tempo 0', { tempo: 0 }],
        ['no bar', { stepsPerBar: 0 }],
        ['nonsense time', { anchorAt: 'soon' }],
    ])('a peer that writes %s starts nothing', (_what, change) => {
        const [a, b] = [new Browser().enter(), new Browser().enter()];
        link(a, b);
        const good = { id: 'x', playing: true, tempo: 120, swing: 50, stepsPerBar: 16, anchorStep: 0, anchorAt: a.now(), by: a.doc.clientID };
        a.doc.getMap(TRANSPORT_MAP).set('run', typeof change === 'string' ? change : { ...good, ...(change as object) });
        pass(100);
        expect(b.playing).toBe(false);
        expect(b.transport.getSnapshot().roomPlaying).toBe(false);
    });
});

describe('a song whose tempo changes (#1828)', () => {
    const song = (map: SongTempoMap | null, range?: { startStep: number; endStep: number; mode: 'loop' }): PlayedSong | null => {
        transportMixStore.setTempo(CLICK_BPM);
        tempoMapStore.set(map);
        arrangementStore.set({
            ...placeClip(createArrangement(256), { id: 'k', track: 'kick', patternSlot: 0, startStep: 0, lengthSteps: 256, loop: true }),
            ...(range ? { range } : {}),
        });
        const clock = new SongClock({ setTiming: () => {}, isSlaveMode: () => false });
        clock.songMode = () => true;
        return clock.song();
    };
    afterEach(() => tempoMapStore.set(null));
    const at = expectedStepSeconds(256);

    it('whoever joins late comes in on a bar of the song, at its time, and stays on it', () => {
        const played = song(CLICK_TEMPO_MAP);
        const [a, b] = [new Browser().enter(), new Browser()];
        for (const x of [a, b]) {
            x.song = played;
            x.live = true;
        }
        a.setPlaying(true);
        const zero = a.last!.heardAt;
        // Into the ramp, which begins on step 128.
        pass(20_000);
        b.enter();
        link(a, b);
        pass(9000);
        const { step } = b.last!;
        expect(step % 16).toBe(0);
        expect(step).toBeGreaterThan(128);
        expect(b.last!.heardAt).toBeCloseTo(zero + at[step] * 1000, 3);
        for (const heard of b.steps) expect(heard.heardAt).toBeCloseTo(zero + at[heard.step] * 1000, 3);
        expect(b.steps.length).toBeGreaterThan(16);
        // Nobody thought they were late when only the tempo had moved.
        expect([a.nudges, b.nudges]).toEqual([[], []]);
    });

    it('a sound card that lags is still held to the run, and one in another song is let be', () => {
        const played = song(CLICK_TEMPO_MAP);
        const [a, b, c] = [new Browser().enter(), new Browser().enter(), new Browser().enter()];
        a.song = b.song = played;
        c.song = song(CLICK_TEMPO_MAP, { startStep: 0, endStep: 128, mode: 'loop' });
        expect(c.song!.key).not.toBe(played!.key);
        for (const x of [a, b, c]) x.live = true;
        link(a, b);
        link(a, c);
        a.setPlaying(true);
        pass(10_000);
        b.nudges.length = c.nudges.length = 0;
        b.audioOrigin -= 0.01;
        c.audioOrigin -= 0.01;
        pass(3000);
        expect(b.nudges.length).toBeGreaterThan(0);
        expect(c.nudges).toEqual([]);
    });

    it('is written again when the song gets, changes or loses its events', () => {
        const a = new Browser().enter();
        a.live = true;
        a.setPlaying(true);
        pass(1000);
        expect(runOf(a).songKey).toBeUndefined();
        a.song = song(CLICK_TEMPO_MAP);
        pass(1500);
        expect(runOf(a)).toMatchObject({ songKey: a.song!.key, songStep: runOf(a).anchorStep });
        a.song = null;
        pass(1500);
        expect(runOf(a)).not.toHaveProperty('songKey');
        expect(runOf(a)).not.toHaveProperty('songStep');
    });
});
