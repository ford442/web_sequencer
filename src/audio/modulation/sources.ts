/**
 * What a modulator puts out at a moment of the song. Pure: live playback and
 * the offline renders call these with the same clock, so they get the same
 * numbers. Nothing here keeps state; where a phase starts over is in the frame.
 */

import { mixSeed } from '@/sequencer/noteFx/chain';
import type { LfoSource, ModSource, RandomSource } from '@/types/modulation';
import { divisionSteps } from './model';

/** One step of the song, as the modulators see it. */
export interface ModClock {
    /** Steps from where the song (or the run, in pattern mode) began. */
    pos: number;
    /** Seconds from there. */
    seconds: number;
    /** Seconds this step lasts, swing and tempo changes included. */
    length: number;
    /** 16th steps in a bar of the song's meter. */
    stepsPerBar: number;
}

/** Where an LFO's phase last started over. */
export interface ModReset {
    pos: number;
    seconds: number;
    /** Tells one restart's random values from the next's. */
    salt: number;
}

export const NO_RESET: ModReset = { pos: 0, seconds: 0, salt: 0 };

/** Keeps a phase that is a whole number but for rounding on the right side of it. */
const EPS = 1e-9;

function idHash(id: string): number {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) | 0;
    return h;
}

/** -1…1, the same for the same parts. */
function randomValue(...parts: number[]): number {
    let h = mixSeed(...parts);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return ((h ^ (h >>> 16)) >>> 0) / 0xffffffff * 2 - 1;
}

/** One period of a drawn shape (0–1, 0.5 neutral) at phase `p`, joined end to start. */
function drawnValue(shape: readonly number[] | undefined, p: number): number {
    if (!shape || shape.length === 0) return 0;
    const at = p * shape.length;
    const i = Math.min(shape.length - 1, Math.floor(at));
    const next = shape[(i + 1) % shape.length];
    return (shape[i] + (next - shape[i]) * (at - i)) * 2 - 1;
}

/** A cycle at phase `p` (0–1): sine and triangle leave 0 upwards, saw rises from -1, square starts high. */
function cycleValue(source: LfoSource, p: number): number {
    switch (source.shape) {
        case 'sine': return Math.sin(2 * Math.PI * p);
        case 'triangle': return p < 0.25 ? 4 * p : p < 0.75 ? 2 - 4 * p : 4 * p - 4;
        case 'saw': return 2 * p - 1;
        case 'square': return p < 0.5 ? 1 : -1;
        case 'custom': return drawnValue(source.customLfoShape, p);
        case 'sh': return 0; // lfoValue
    }
}

/** Periods gone by at `at` (0–1) of the way through the clock's step, since the last reset. */
export function lfoCycles(source: LfoSource, clock: ModClock, at: number, reset: ModReset): number {
    const since = source.sync
        ? (clock.pos + at - reset.pos) / divisionSteps(source.division, clock.stepsPerBar)
        : (clock.seconds + at * clock.length - reset.seconds) * source.rateHz;
    return since + source.phase + EPS;
}

function lfoValue(source: LfoSource, clock: ModClock, at: number, reset: ModReset, seed: number): number {
    const cycles = lfoCycles(source, clock, at, reset);
    const whole = Math.floor(cycles);
    if (source.shape === 'sh') return randomValue(seed, idHash(source.id), whole, reset.salt);
    return cycleValue(source, cycles - whole);
}

function stepRandomValue(source: RandomSource, clock: ModClock, at: number, seed: number): number {
    const id = idHash(source.id);
    const pos = Math.floor(clock.pos);
    const value = randomValue(seed, id, pos);
    if (at >= source.smooth) return value;
    const from = randomValue(seed, id, pos - 1);
    return from + (value - from) * (at / source.smooth);
}

/**
 * `source` at `at` (0–1) of the way through the clock's step. LFOs and random
 * sources are -1…1; a follower is its strip's `level`, 0…1.
 */
export function modSourceValue(source: ModSource, clock: ModClock, at: number, reset: ModReset, seed: number, level: number): number {
    switch (source.kind) {
        case 'lfo': return lfoValue(source, clock, at, reset, seed);
        case 'random': return stepRandomValue(source, clock, at, seed);
        case 'follower': return level;
    }
}
