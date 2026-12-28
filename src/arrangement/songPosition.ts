/**
 * How the song position moves (#1812): one step at a time, back to its start at
 * the end or to the loop braces' first step at their last. The step handler, the
 * clip player and the recorder share this, so all three wrap on the same step.
 */
import type { Arrangement } from '@/types/song';
import { arrangementEnd } from './model';

/** A repeat of the song position: after step `to - 1` comes `from`. */
export interface SongWrap {
    from: number;
    to: number;
}

/** The range when it is on in `mode`. */
export function activeRange(arrangement: Arrangement, mode: 'loop' | 'punch'): SongWrap | null {
    const { range } = arrangement;
    return range?.mode === mode ? { from: range.startStep, to: range.endStep } : null;
}

/**
 * The wrap ahead of song step `pos`: the loop braces, or the whole song past
 * them or without them. `open` (a recording that may run past the last clip)
 * keeps the song from starting over.
 */
export function songWrapAt(arrangement: Arrangement, pos: number, open = false): SongWrap {
    const loop = activeRange(arrangement, 'loop');
    if (loop && pos < loop.to) return loop;
    return { from: 0, to: open ? Infinity : arrangementEnd(arrangement) };
}

/** The song step after `pos`. */
export function nextSongStep(pos: number, wrap: SongWrap): number {
    const next = pos + 1;
    // Past the end already: the song got shorter while it played.
    return next < wrap.to ? next : next === wrap.to ? wrap.from : next % wrap.to;
}

/**
 * Where a run stands that has counted to `absStep`: a run begins at the song step
 * of its first count (`songRunStart`), so someone who joins a room's run partway
 * finds the position the others got to one step at a time.
 */
export function songStepOfRun(arrangement: Arrangement, absStep: number, open = false): number {
    const loop = activeRange(arrangement, 'loop');
    if (loop) return absStep < loop.to ? absStep : loop.from + (absStep - loop.from) % (loop.to - loop.from);
    return open ? absStep : absStep % arrangementEnd(arrangement);
}

/**
 * Where PLAY begins the song, and how many bars are counted in before it. With
 * the loop on, at the loop. For a punch-in (`punchIn`), as many bars ahead of it
 * as the count-in has, at least one: the song itself is the count-in, and bars
 * it does not have before the punch are counted.
 */
export function songRunStart(
    arrangement: Arrangement,
    { punchIn, countInBars, stepsPerBar }: { punchIn: boolean; countInBars: number; stepsPerBar: number },
): { absStep: number; countInBars: number } {
    const punch = punchIn ? activeRange(arrangement, 'punch') : null;
    if (punch) {
        const preRoll = Math.max(1, countInBars) * stepsPerBar;
        const absStep = Math.max(0, punch.from - preRoll);
        const missing = Math.ceil((preRoll - (punch.from - absStep)) / stepsPerBar);
        return { absStep, countInBars: Math.min(countInBars, missing) };
    }
    return { absStep: activeRange(arrangement, 'loop')?.from ?? 0, countInBars };
}
