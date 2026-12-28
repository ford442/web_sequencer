/**
 * Where the metronome clicks (#1812): pure arithmetic over the transport's
 * steps. A beat is the meter's felt beat (`stepsPerBeat`), and the click stays
 * straight when the song swings.
 */
import type { TransportGrid } from '@/utils/songMeter';

export interface Click {
    /** AudioContext time. */
    at: number;
    /** First beat of a bar. */
    accent: boolean;
}

/** Seconds of one straight 16th step. */
export function straightStepSeconds(tempo: number): number {
    return 60 / (Math.max(1, tempo) * 4);
}

export interface ClickStep {
    /** Step counted from the first step of a bar: the song's, or the run's outside the song. */
    step: number;
    /** The clock's absolute step count: an odd one sounds late when the song swings. */
    absStep: number;
    /** AudioContext time the clock gave the step. */
    time: number;
    /** The run's first step. */
    first: boolean;
}

/** The bars of a song whose meter or tempo changes (#1828). */
export interface ClickSong {
    gridAt(step: number): { startStep: number; stepsPerBar: number; stepsPerBeat: number };
    /** Seconds of this step, straight, when the tempo moves. */
    stepSeconds?: number;
}

/**
 * The clicks to schedule when the clock posts a step. A beat on an odd step (a
 * meter in 16ths, a bar of odd length) is swung by the clock, so the even step
 * before it schedules it, a straight step after itself.
 */
export function clicksForStep(info: ClickStep, grid: TransportGrid, tempo: number, song?: ClickSong): Click[] {
    const beatAt = (step: number, at: number): Click[] => {
        const bar = song ? song.gridAt(step) : { ...grid, startStep: 0 };
        const inBar = (step - bar.startStep) % bar.stepsPerBar;
        return inBar % bar.stepsPerBeat === 0 ? [{ at, accent: inBar === 0 }] : [];
    };
    if (info.absStep % 2 !== 0) return info.first ? beatAt(info.step, info.time) : [];
    return [...beatAt(info.step, info.time), ...beatAt(info.step + 1, info.time + (song?.stepSeconds ?? straightStepSeconds(tempo)))];
}

/** Seconds a count-in of `bars` bars takes. */
export function countInSeconds(bars: number, grid: TransportGrid, tempo: number): number {
    return bars * grid.stepsPerBar * straightStepSeconds(tempo);
}

/** The clicks of a count-in of `leadInSec` seconds that ends as the run begins, at `startAt`. */
export function countInClicks(startAt: number, leadInSec: number, grid: TransportGrid, tempo: number): Click[] {
    const beat = grid.stepsPerBeat * straightStepSeconds(tempo);
    const beats = Math.round(leadInSec / beat);
    const beatsPerBar = Math.max(1, Math.round(grid.stepsPerBar / grid.stepsPerBeat));
    return Array.from({ length: beats }, (_, i) => ({
        at: startAt - (beats - i) * beat,
        accent: (beats - i) % beatsPerBar === 0,
    }));
}
