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
 * After the start each browser runs on its own audio clock. Tempo changes reach
 * all of them through the song; the run is then written again from what is
 * really playing, for those who join later.
 */

import type * as Y from 'yjs';
import type { TimeSignature } from '@/utils/musicTheory';
import { stepsPerBar } from '@/utils/musicTheory';
import type { TransportClockController } from '@/midi/clock/TransportClockController';
import type { ClockStart } from '@/midi/clock/types';
import { earliestStart, readOutputClock } from '@/midi/clock/outputClock';
import { MAX_REMOTE_TEMPO, MIN_REMOTE_TEMPO } from '../remoteShape';
import type { WebrtcProvider } from '../providers/webrtc';
import { nextBar, parseRun, type RoomRun } from './roomRun';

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

export interface SongMeterNow {
    tempo: number;
    swing: number;
    timeSignature: TimeSignature;
}

export interface RoomTransportOptions {
    doc: Y.Doc;
    provider: Pick<WebrtcProvider, 'role' | 'now' | 'clockOffset' | 'peers' | 'subscribe'>;
    clock: Pick<TransportClockController, 'setStartPlanner' | 'replan' | 'onStep' | 'isSlaveMode' | 'audioContext'>;
    song: { read(): SongMeterNow; subscribe(listener: () => void): () => void };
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
        options.clock.setStartPlanner((context) => this.plan(context));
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
        this.listeners.clear();
    }

    // ---- starting ----

    /** Called by the clock as it starts: on the room's bar, if there is one. */
    private plan(context: AudioContext): ClockStart | null {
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
                const { step, at } = nextBar(run, now + offset, earliest + offset);
                return this.begin(run, at - offset, output.audioTimeAt(at - offset), step);
            }
            if (this.peers.has(run.by)) {
                // They are playing and we will know their clock in a moment.
                this.retrySoon();
                return null;
            }
        }
        if (provider.role !== 'editor') return null;
        const startsAt = Math.max(earliest, now + (this.peers.size > 0 ? START_LEAD_MS : 0));
        const started = this.writeNew(0, startsAt);
        return this.begin(started, startsAt, output.audioTimeAt(startsAt), 0);
    }

    private begin(run: RoomRun, startsAt: number, audioTime: number, absStep: number): ClockStart {
        this.current = { id: run.id, anchorAt: run.anchorAt, startsAt };
        this.leftRun = null;
        this.publish();
        return { audioTime, absStep };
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
            if (run.id !== this.leftRun && this.options.canPlay()) this.options.setPlaying(true);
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
            const meter = this.meter();
            if (played && (Object.keys(meter) as (keyof typeof meter)[]).some((key) => played[key] !== meter[key])) this.rewrite = true;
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

    /** Write the run from a step of our own, when that is due. */
    private onStep(audioTime: number, absStep: number): void {
        const { clock, provider, doc } = this.options;
        const announce = this.playing && !this.current && this.following() && !this.roomPlays(this.run());
        if (!(this.rewrite || announce) || !clock.audioContext || provider.role !== 'editor') return;
        this.rewrite = false;
        const heardAt = readOutputClock(clock.audioContext, provider.now()).heardAt(audioTime);
        const run = this.playedRun();
        if (run) {
            this.write({ ...run, ...this.meter(), anchorStep: absStep, anchorAt: heardAt, by: doc.clientID });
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

    private writeNew(anchorStep: number, anchorAt: number): RoomRun {
        return this.write({
            ...this.meter(), id: crypto.randomUUID(), playing: true, anchorStep, anchorAt, by: this.options.doc.clientID,
        });
    }

    private meter(): Pick<RoomRun, 'tempo' | 'swing' | 'stepsPerBar'> {
        const { tempo, swing, timeSignature } = this.options.song.read();
        return {
            tempo: Math.min(MAX_REMOTE_TEMPO, Math.max(MIN_REMOTE_TEMPO, tempo)),
            swing: Math.min(100, Math.max(0, swing)),
            stepsPerBar: stepsPerBar(timeSignature) ?? 16,
        };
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
