/**
 * Plays a room in time (#1597 P5 groundwork): PLAY and STOP in one browser are
 * PLAY and STOP in all of them, and each starts on the same bar.
 *
 * The run (`roomRun.ts`) travels in the doc's `transport` map. Whoever presses
 * PLAY writes one that begins a moment later, so that the others hear of it in
 * time; anyone who does not make it, or joins later, comes in on the next bar.
 * Browsers' clocks differ, so a run is read through the offset the provider
 * measured to its writer, and turned into this browser's audio time through
 * the time its output is heard (`outputClock.ts`).
 *
 * After the start each browser runs on its own audio clock, and holds it to the
 * run: sound cards differ a little, and one that skips a buffer is late from
 * then on. Tempo changes reach all of them through the song; the run is then
 * written again from what is really playing.
 */

import type * as Y from 'yjs';
import type { TimeSignature } from '@/utils/musicTheory';
import { stepsPerBar } from '@/utils/musicTheory';
import type { TransportClockController } from '@/midi/clock/TransportClockController';
import type { ClockStart, StartRequest } from '@/midi/clock/types';
import { earliestStart, outputSettled, readOutputClock } from '@/midi/clock/outputClock';
import { MAX_REMOTE_TEMPO, MIN_REMOTE_TEMPO } from '../remoteShape';
import type { WebrtcProvider } from '../providers/webrtc';
import type { PlayedSong } from '@/midi/clock/songClock';
import { dueAt, nextBar, parseRun, SongRun, type RoomRun } from './roomRun';

/** Root map of the doc. Not song data: never undone, saved in no song. */
export const TRANSPORT_MAP = 'transport';
const RUN_KEY = 'run';
/** Transaction origin of the room's transport. */
export const TRANSPORT_ORIGIN = 'hyphon:transport';

/** How far ahead PLAY starts when there are others to tell. */
export const START_LEAD_MS = 400;
/** A tempo drag is one change. */
const SETTLE_MS = 500;
const CLOCK_RETRY_MS = 200;
/** How often a start that was planned is looked at again until it is heard. */
const START_CHECK_MS = 50;
/** Less than this is noise, or not worth a correction. */
const HOLD_MS = 3;
/** This many steps in a row must agree on how late we are. */
const HOLD_STEPS = 5;
/** Corrected at once: nobody hears a step moved by this much. */
const MAX_NUDGE_MS = 15;
/** Further off than this, start again on the next bar. */
const MAX_LATE_MS = 100;

export interface SongMeterNow {
    tempo: number;
    swing: number;
    timeSignature: TimeSignature;
}

export interface RoomTransportOptions {
    doc: Y.Doc;
    provider: Pick<WebrtcProvider, 'role' | 'now' | 'clockOffset' | 'peers' | 'subscribe'>;
    clock: Pick<TransportClockController, 'setStartPlanner' | 'replan' | 'nudge' | 'onStep' | 'isSlaveMode' | 'audioContext'>;
    song: {
        read(): SongMeterNow;
        subscribe(listener: () => void): () => void;
        /** The song this browser plays, when its tempo or meter changes (#1828). */
        played?(): PlayedSong | null;
    };
    /** Starts or stops the app's transport. */
    setPlaying(playing: boolean): void;
    /** False until the person has started the audio engine. */
    canPlay(): boolean;
    /** The app is playing already; the room hears of it. */
    playing?: boolean;
}

export interface RoomTransportSnapshot {
    /** Whether this browser plays along. */
    follow: boolean;
    /** Somebody in the room is playing. */
    roomPlaying: boolean;
}

interface CurrentRun {
    id: string;
    anchorAt: number;
    /** When this browser's first step is heard. */
    startsAt: number;
    /** Our steps have the run's numbers, so its times are ours. */
    held: boolean;
}

export class RoomTransport {
    private readonly options: RoomTransportOptions;
    private readonly map: Y.Map<unknown>;
    private readonly release: (() => void)[];
    private readonly listeners = new Set<() => void>();
    private snapshot: RoomTransportSnapshot = { follow: true, roomPlaying: false };
    private playing = false;
    private current: CurrentRun | null = null;
    /** A run this browser stopped following while it went on. */
    private leftRun: string | null = null;
    private peers = new Set<number>();
    private rewrite = false;
    private settleTimer: ReturnType<typeof setTimeout> | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private startTimer: ReturnType<typeof setInterval> | null = null;
    /** How late the last few steps were, in milliseconds. */
    private late: number[] = [];
    /** The run in our song, from step to step. */
    private songRun: SongRun | null = null;

    constructor(options: RoomTransportOptions) {
        this.options = options;
        this.map = options.doc.getMap(TRANSPORT_MAP);
        this.peers = new Set(options.provider.peers());
        this.playing = options.playing ?? false;
        const onRun = (_event: unknown, transaction: Y.Transaction) => {
            this.publish();
            if (!transaction.local) this.catchUp();
        };
        this.map.observe(onRun);
        options.clock.setStartPlanner((context, request) => this.plan(context, request));
        this.release = [
            () => this.map.unobserve(onRun),
            () => options.clock.setStartPlanner(null),
            options.clock.onStep((_step, audioTime, absStep) => this.onStep(audioTime, absStep)),
            options.song.subscribe(() => this.onSong()),
            options.provider.subscribe(() => this.onRoom()),
        ];
        this.publish();
        this.catchUp();
    }

    // Arrows: passed bare to useSyncExternalStore.
    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    getSnapshot = (): RoomTransportSnapshot => this.snapshot;

    setFollow(follow: boolean): void {
        if (follow === this.snapshot.follow) return;
        this.snapshot = { ...this.snapshot, follow };
        this.leftRun = null;
        if (!follow) this.current = null;
        this.publish(true);
        this.catchUp();
    }

    /** The app's transport started or stopped, whoever asked for it. */
    appPlaying(playing: boolean): void {
        if (playing === this.playing) return;
        this.playing = playing;
        if (!playing) {
            const { current } = this;
            const run = this.run();
            this.current = null;
            this.rewrite = false;
            if (current && run?.playing && run.id === current.id) {
                this.leftRun = run.id;
                if (this.options.provider.role === 'editor') this.write({ ...run, playing: false });
            }
        }
        this.publish();
    }

    /** Stop taking part. What plays goes on; the others' run does too. */
    destroy(): void {
        this.release.forEach((off) => off());
        if (this.settleTimer !== null) clearTimeout(this.settleTimer);
        if (this.retryTimer !== null) clearTimeout(this.retryTimer);
        this.stopStartCheck();
        this.listeners.clear();
    }

    // ---- starting ----

    /** Called by the clock as it starts: on the room's bar, if there is one. */
    private plan(context: AudioContext, request: StartRequest): ClockStart | null {
        this.current = null;
        if (!this.following()) return null;
        const { provider } = this.options;
        const now = provider.now();
        const output = readOutputClock(context, now);
        const earliest = earliestStart(context, output);
        const run = this.run();
        if (run?.playing) {
            const offset = this.offsetTo(run);
            if (offset !== null) {
                // Joining takes a moment of its own, and the start is watched for as long.
                const joining = run.anchorAt <= now + offset;
                const from = joining ? Math.max(earliest, now + START_LEAD_MS) : earliest;
                const song = this.options.song.played?.() ?? null;
                const inSong = this.inSong(run)?.nextBar(now + offset, from + offset);
                const { step, at } = inSong ?? nextBar(run, now + offset, from + offset);
                const held = inSong ? song?.stepAt(step) === inSong.songStep : Math.abs(dueAt(run, step) - at) < 1;
                return this.begin(run, at - offset, output.audioTimeAt(at - offset), step, held);
            }
            if (this.peers.has(run.by)) {
                // They are playing and we will know their clock in a moment.
                this.retrySoon();
                return null;
            }
        }
        if (provider.role !== 'editor') return null;
        // The room waits for our count-in, and begins where we do. A run it joins has neither.
        const { absStep, leadInSec } = request;
        const leadMs = leadInSec * 1000;
        const startsAt = Math.max(earliest, now + (this.peers.size > 0 ? START_LEAD_MS : 0)) + leadMs;
        const started = this.writeNew(absStep, startsAt, leadMs);
        return { ...this.begin(started, startsAt, output.audioTimeAt(startsAt), absStep), leadInSec };
    }

    private begin(run: RoomRun, startsAt: number, audioTime: number, absStep: number, held = true): ClockStart {
        this.current = { id: run.id, anchorAt: run.anchorAt, startsAt, held };
        this.leftRun = null;
        this.late = [];
        this.watchStart(audioTime);
        this.publish();
        return { audioTime, absStep };
    }

    /** Starting is work, and may make the output skip: move the first step until it is on its way. */
    private watchStart(audioTime: number): void {
        this.stopStartCheck();
        let planned = audioTime;
        this.startTimer = setInterval(() => {
            const { clock, provider } = this.options;
            const now = provider.now();
            if (!this.current || !clock.audioContext || now > this.current.startsAt - START_CHECK_MS) {
                this.stopStartCheck();
                return;
            }
            const late = readOutputClock(clock.audioContext, now).heardAt(planned) - this.current.startsAt;
            if (Math.abs(late) < HOLD_MS / 2 || Math.abs(late) > MAX_LATE_MS) return;
            planned -= late / 1000;
            clock.nudge(-late / 1000);
        }, START_CHECK_MS);
    }

    private stopStartCheck(): void {
        if (this.startTimer !== null) clearInterval(this.startTimer);
        this.startTimer = null;
    }

    /** Do what the room does now. Also for the app to call when it has become able to play. */
    catchUp(): void {
        const run = this.run();
        if (!run || !this.following()) return;
        if (!run.playing) {
            if (this.playing && this.current?.id === run.id) this.options.setPlaying(false);
            return;
        }
        if (this.offsetTo(run) === null) {
            if (this.peers.has(run.by)) this.retrySoon();
            return;
        }
        if (!this.playing) {
            if (run.id === this.leftRun || !this.options.canPlay()) return;
            // Better a bar late than out of time: sound that has only just been started is not even yet.
            const { audioContext } = this.options.clock;
            if (audioContext && !outputSettled(audioContext)) this.retrySoon();
            else this.options.setPlaying(true);
            return;
        }
        const { current } = this;
        // Another run than the one we play; or this one, moved before we came in.
        const moved = current?.anchorAt !== run.anchorAt && this.options.provider.now() < (current?.startsAt ?? 0) - START_LEAD_MS / 2;
        if (current?.id !== run.id || moved) this.options.clock.replan();
    }

    private retrySoon(): void {
        this.retryTimer ??= setTimeout(() => {
            this.retryTimer = null;
            this.catchUp();
        }, CLOCK_RETRY_MS);
    }

    // ---- keeping the run true ----

    private onSong(): void {
        const run = this.playedRun();
        if (!run || run.by !== this.options.doc.clientID) return;
        if (this.settleTimer !== null) clearTimeout(this.settleTimer);
        this.settleTimer = setTimeout(() => {
            this.settleTimer = null;
            const played = this.playedRun();
            if (played && !this.sameMeter(played)) this.rewrite = true;
        }, SETTLE_MS);
    }

    private onRoom(): void {
        const before = this.peers;
        const peers = this.options.provider.peers();
        if (peers.length === before.size && peers.every((id) => before.has(id))) return;
        this.peers = new Set(peers);
        this.publish();
        const run = this.playedRun();
        if (run) {
            // Somebody new needs a run that has not drifted; one whose writer left needs a new writer.
            const ours = run.by === this.options.doc.clientID;
            if (ours ? peers.some((id) => !before.has(id)) : !this.peers.has(run.by)) this.rewrite = true;
        }
        this.catchUp();
    }

    /** `run` timed by our song, when it has a tempo map and the run is of the same song. */
    private inSong(run: RoomRun): SongRun | null {
        const song = this.options.song.played?.() ?? null;
        if (!this.songRun?.is(run, song)) this.songRun = SongRun.of(run, song);
        return this.songRun;
    }

    /** When our step `absStep` is due by `run`, on its clock; null when it does not say. */
    private due(run: RoomRun, absStep: number): number | null {
        if (run.songKey === undefined) return dueAt(run, absStep);
        const due = this.inSong(run)?.dueAt(absStep);
        return due && due.songStep === this.options.song.played?.()?.stepAt(absStep) ? due.at : null;
    }

    private onStep(audioTime: number, absStep: number): void {
        const run = this.playedRun();
        // The loop, the song's length or song mode changed: no meter change says so.
        if (run?.by === this.options.doc.clientID && this.settleTimer === null && run.songKey !== this.meter().songKey) this.onSong();
        this.writeFrom(audioTime, absStep);
        this.hold(audioTime, absStep);
    }

    /** Stay on the run: once several steps agree that we are off, move the next ones. */
    private hold(audioTime: number, absStep: number): void {
        const { clock, provider } = this.options;
        const run = this.playedRun();
        const offset = run && this.offsetTo(run);
        // Alone there is nobody to be in time with; after a tempo change the run is not true yet.
        if (!run || offset === null || !this.current?.held || !clock.audioContext || this.peers.size === 0 || !this.sameMeter(run)) {
            this.late = [];
            return;
        }
        const due = this.due(run, absStep);
        if (due === null) {
            this.late = [];
            return;
        }
        const heardAt = readOutputClock(clock.audioContext, provider.now()).heardAt(audioTime);
        this.late = [...this.late, heardAt - (due - offset)].slice(-HOLD_STEPS);
        const sorted = [...this.late].sort((a, b) => a - b);
        if (sorted.length < HOLD_STEPS || sorted[HOLD_STEPS - 1] - sorted[0] > HOLD_MS) return;
        const late = sorted[HOLD_STEPS >> 1];
        if (Math.abs(late) <= HOLD_MS) return;
        this.late = [];
        if (Math.abs(late) > MAX_LATE_MS) clock.replan();
        else clock.nudge(-Math.max(-MAX_NUDGE_MS, Math.min(MAX_NUDGE_MS, late)) / 1000);
    }

    /** Write the run from a step of our own, when that is due. */
    private writeFrom(audioTime: number, absStep: number): void {
        const { clock, provider, doc } = this.options;
        const announce = this.playing && !this.current && this.following() && !this.roomPlays(this.run());
        if (!(this.rewrite || announce) || !clock.audioContext || provider.role !== 'editor') return;
        this.rewrite = false;
        const heardAt = readOutputClock(clock.audioContext, provider.now()).heardAt(audioTime);
        const run = this.playedRun();
        if (run) {
            const { songKey: _key, songStep: _step, ...rest } = run;
            this.write({ ...rest, ...this.meter(), ...this.songStep(absStep), anchorStep: absStep, anchorAt: heardAt, by: doc.clientID });
            if (this.current) this.current.anchorAt = heardAt;
        } else if (announce) {
            // Playing since before the room: from here on it is the room's run.
            this.begin(this.writeNew(absStep, heardAt), heardAt, audioTime, absStep);
        }
    }

    // ---- the doc ----

    private run(): RoomRun | null {
        return parseRun(this.map.get(RUN_KEY));
    }

    /** The room's run, while this browser plays it. */
    private playedRun(): RoomRun | null {
        const run = this.run();
        return this.playing && run?.playing && run.id === this.current?.id ? run : null;
    }

    private write(run: RoomRun): RoomRun {
        this.options.doc.transact(() => this.map.set(RUN_KEY, { ...run }), TRANSPORT_ORIGIN);
        return run;
    }

    private writeNew(anchorStep: number, anchorAt: number, leadMs = 0): RoomRun {
        return this.write({
            ...this.meter(), ...this.songStep(anchorStep), id: crypto.randomUUID(), playing: true, anchorStep, anchorAt, by: this.options.doc.clientID,
            ...(leadMs > 0 ? { leadMs } : {}),
        });
    }

    private meter(): Pick<RoomRun, 'tempo' | 'swing' | 'stepsPerBar' | 'songKey'> {
        const { tempo, swing, timeSignature } = this.options.song.read();
        const song = this.options.song.played?.();
        return {
            tempo: Math.min(MAX_REMOTE_TEMPO, Math.max(MIN_REMOTE_TEMPO, tempo)),
            swing: Math.min(100, Math.max(0, swing)),
            stepsPerBar: stepsPerBar(timeSignature) ?? 16,
            ...(song ? { songKey: song.key } : {}),
        };
    }

    private songStep(absStep: number): Pick<RoomRun, 'songStep'> {
        const song = this.options.song.played?.();
        return song ? { songStep: song.stepAt(absStep) } : {};
    }

    private sameMeter(run: RoomRun): boolean {
        const meter = this.meter();
        return (['tempo', 'swing', 'stepsPerBar', 'songKey'] as const).every((key) => run[key] === meter[key]);
    }

    private following(): boolean {
        return this.snapshot.follow && !this.options.clock.isSlaveMode();
    }

    /** What to add to our clock to get the run's, or null when its writer is not here. */
    private offsetTo(run: RoomRun): number | null {
        return run.by === this.options.doc.clientID ? 0 : this.options.provider.clockOffset(run.by);
    }

    /** Whether anybody plays `run`: one left in the doc by somebody long gone says nothing. */
    private roomPlays(run: RoomRun | null): boolean {
        return run?.playing === true
            && (run.by === this.options.doc.clientID ? this.playing && this.current !== null : this.peers.has(run.by));
    }

    private publish(force = false): void {
        const roomPlaying = this.roomPlays(this.run());
        if (!force && roomPlaying === this.snapshot.roomPlaying) return;
        this.snapshot = { ...this.snapshot, roomPlaying };
        for (const listener of [...this.listeners]) listener();
    }
}
