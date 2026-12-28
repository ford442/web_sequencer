/**
 * The room's transport, as the doc holds it (#1597 P5 groundwork; docs/collab.md,
 * "Playing together"). Pure: no doc, no clock, no audio.
 *
 * A run is one press of PLAY. It says which step was heard when, on the clock
 * of the browser that wrote it, and how long a step is; everybody else works
 * out the next bar from that. It is one value in the doc, so two people who
 * press PLAY at once end up on one run, not on a mix of two.
 */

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
}

/** A start further away than this is a wrong clock, or a wrong peer. */
export const MAX_START_AHEAD_MS = 5000;
/** The longest count-in: four bars of the longest meter (32 beats) at the slowest tempo. */
const MAX_LEAD_MS = 4 * 32 * 2000;
const MAX_STEP = 1e9;

const between = (value: unknown, min: number, max: number): value is number =>
    typeof value === 'number' && value >= min && value <= max;

/** The run a peer wrote, or null when it is not one. */
export function parseRun(value: unknown): RoomRun | null {
    if (value === null || typeof value !== 'object') return null;
    const { id, playing, tempo, swing, stepsPerBar, anchorStep, anchorAt, by, leadMs } = value as Record<string, unknown>;
    if (typeof id !== 'string' || id.length === 0 || id.length > 64 || typeof playing !== 'boolean') return null;
    if (!between(tempo, 30, 300) || !between(swing, 0, 100)) return null;
    if (!between(stepsPerBar, 1, 256) || !Number.isInteger(stepsPerBar)) return null;
    if (!between(anchorStep, 0, MAX_STEP) || !Number.isInteger(anchorStep)) return null;
    if (!between(anchorAt, -1e12, 1e12) || !between(by, 0, Number.MAX_SAFE_INTEGER)) return null;
    return {
        id, playing, tempo, swing, stepsPerBar, anchorStep, anchorAt, by,
        ...(between(leadMs, 1, MAX_LEAD_MS) ? { leadMs } : {}),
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
