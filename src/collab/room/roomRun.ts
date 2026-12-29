/**
 * The room's transport, as the doc holds it (#1597 P5 groundwork; docs/collab.md,
 * "Playing together"). Pure: no doc, no clock, no audio.
 *
 * A run is one press of PLAY. It says which step was heard when, on the clock
 * of the browser that wrote it, and how long a step is; everybody else works
 * out the next bar from that. It is one value in the doc, so two people who
 * press PLAY at once end up on one run, not on a mix of two.
 */

import type { PlayedSong } from '@/midi/clock/songClock';
import { swingPercentToClock } from '@/utils/musicTheory';

export interface RoomRun {
    id: string;
    playing: boolean;
    tempo: number;
    /** MPC percent, as the song has it. */
    swing: number;
    stepsPerBar: number;
    /** Absolute step (from the start of the run) heard at `anchorAt`. */
    anchorStep: number;
    /** `performance.now()` milliseconds of the browser `by`. */
    anchorAt: number;
    /** Doc client id of the browser whose clock `anchorAt` is on. */
    by: number;
    /** Milliseconds of count-in before the first step, when whoever pressed PLAY has one (#1812). */
    leadMs?: number;
    /** Set when the run plays a song whose tempo or meter changes (#1828): which song, and where in it `anchorStep` is. */
    songKey?: string;
    songStep?: number;
}

/** A start further away than this is a wrong clock, or a wrong peer. */
export const MAX_START_AHEAD_MS = 5000;
/** The longest count-in: four bars of the longest meter (32 beats) at the slowest tempo. */
const MAX_LEAD_MS = 4 * 32 * 2000;
const MAX_STEP = 1e9;
/** A song is followed step by step from the run's anchor, for this many steps: a day and more. */
const MAX_WALK = 1_000_000;

const between = (value: unknown, min: number, max: number): value is number =>
    typeof value === 'number' && value >= min && value <= max;

/** The run a peer wrote, or null when it is not one. */
export function parseRun(value: unknown): RoomRun | null {
    if (value === null || typeof value !== 'object') return null;
    const { id, playing, tempo, swing, stepsPerBar, anchorStep, anchorAt, by, leadMs, songKey, songStep } = value as Record<string, unknown>;
    if (typeof id !== 'string' || id.length === 0 || id.length > 64 || typeof playing !== 'boolean') return null;
    if (!between(tempo, 30, 300) || !between(swing, 0, 100)) return null;
    if (!between(stepsPerBar, 1, 256) || !Number.isInteger(stepsPerBar)) return null;
    if (!between(anchorStep, 0, MAX_STEP) || !Number.isInteger(anchorStep)) return null;
    if (!between(anchorAt, -1e12, 1e12) || !between(by, 0, Number.MAX_SAFE_INTEGER)) return null;
    return {
        id, playing, tempo, swing, stepsPerBar, anchorStep, anchorAt, by,
        ...(between(leadMs, 1, MAX_LEAD_MS) ? { leadMs } : {}),
        ...(typeof songKey === 'string' && songKey.length <= 64 && between(songStep, 0, MAX_STEP) && Number.isInteger(songStep)
            ? { songKey, songStep } : {}),
    };
}

/** Milliseconds from step 0 of the run to `step`: the clock worklet's swing model. */
export function stepOffsetMs(run: Pick<RoomRun, 'tempo' | 'swing'>, step: number): number {
    const base = 60_000 / (run.tempo * 4);
    const late = Math.abs(step % 2) === 1 ? swingPercentToClock(run.swing) * base * 0.5 : 0;
    return step * base + late;
}

/** When `step` of `run` is due, on the clock of the run's writer. */
export function dueAt(run: RoomRun, step: number): number {
    return run.anchorAt - stepOffsetMs(run, run.anchorStep) + stepOffsetMs(run, step);
}

/**
 * The first bar of `run` that can still be made: it starts at `earliest` or
 * later. Times are on the clock of the run's writer.
 */
export function nextBar(run: RoomRun, now: number, earliest: number): { step: number; at: number } {
    const zero = dueAt(run, 0);
    const bar = run.stepsPerBar;
    const barMs = stepOffsetMs({ tempo: run.tempo, swing: 50 }, bar);
    // A run about to begin has nothing before its first step.
    const begins = run.anchorAt > earliest && run.anchorAt <= now + MAX_START_AHEAD_MS + (run.leadMs ?? 0);
    let n = Math.ceil(run.anchorStep / bar);
    if (!begins) n = Math.floor((earliest - zero) / barMs) - 1;
    while (zero + stepOffsetMs(run, n * bar) < earliest) n++;
    const at = zero + stepOffsetMs(run, n * bar);
    // Two bars, so that the swing's parity is kept.
    const step = n >= 0 ? n * bar : (((n % 2) + 2) % 2) * bar;
    return { step, at };
}

/**
 * A run of a song whose tempo or meter changes (#1828), in a browser that has
 * the same song: its steps are timed by walking the song on from the anchor.
 */
export class SongRun {
    private readonly run: RoomRun;
    private readonly song: PlayedSong;
    private walk!: ReturnType<PlayedSong['walkFrom']>;
    private first!: number;

    private constructor(run: RoomRun, song: PlayedSong) {
        this.run = run;
        this.song = song;
        this.rewind();
    }

    /** `run` in `song`, or null when they are not the same song. */
    static of(run: RoomRun, song: PlayedSong | null): SongRun | null {
        return song && run.songKey === song.key ? new SongRun(run, song) : null;
    }

    /** Is this still `run` in `song`? */
    is(run: RoomRun, song: PlayedSong | null): boolean {
        const { id, anchorStep, anchorAt, songStep, songKey } = this.run;
        return song === this.song && run.id === id && run.anchorStep === anchorStep && run.anchorAt === anchorAt
            && run.songStep === songStep && run.songKey === songKey;
    }

    private rewind(): void {
        this.walk = this.song.walkFrom(this.run.anchorStep, this.run.songStep ?? 0);
        this.first = this.walk.seconds;
    }

    private get at(): number {
        return this.run.anchorAt + (this.walk.seconds - this.first) * 1000;
    }

    /** When `step` is due on the writer's clock, and the song step it plays. Null before the anchor. */
    dueAt(step: number): { at: number; songStep: number } | null {
        if (step < this.run.anchorStep || step - this.run.anchorStep > MAX_WALK) return null;
        if (step < this.walk.absStep) this.rewind();
        while (this.walk.absStep < step) this.walk.advance();
        return { at: this.at, songStep: this.walk.pos };
    }

    /** `nextBar` on the song's own bars. Null for a run that is not to be believed. */
    nextBar(now: number, earliest: number): { step: number; at: number; songStep: number } | null {
        const { anchorAt, anchorStep, leadMs = 0 } = this.run;
        if (anchorAt > now + MAX_START_AHEAD_MS + leadMs) return null;
        this.rewind();
        const { walk } = this;
        const found = () => ({ step: walk.absStep, at: this.at, songStep: walk.pos });
        if (anchorAt >= earliest) return found();
        while (walk.absStep - anchorStep < MAX_WALK) {
            walk.advance();
            if (this.song.isBar(walk.pos) && this.at >= earliest) return found();
        }
        return null;
    }
}
