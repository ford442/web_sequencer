/**
 * The bars of the arrangement's ruler (#1828): where each begins, how long it
 * is, and what the pointer snaps to, in a song whose meter may change.
 */
import type { CSSProperties } from 'react';
import type { TempoMap } from '@/arrangement/tempoMap';
import type { TimeSignature } from '@/utils/musicTheory';

/** Extra empty bars drawn past the loop point, so there is room to drop clips. */
const TAIL_BARS = 4;

export interface TimelineBar {
    bar: number;
    startStep: number;
    steps: number;
    timeSignature: TimeSignature;
}

export interface TimelineGrid {
    bars: TimelineBar[];
    totalSteps: number;
    /** Steps a drag moves by. Every bar line is on it. */
    snap: number;
    /** A song step as "bar.beat.sixteenth". */
    position: (step: number) => string;
    /** A length from `start`: in bars when it is whole ones, else in steps. */
    length(steps: number, start?: number): string;
    /** First step of the bar after `step`'s, and of the one before it (or its own, inside it). */
    barAfter(step: number): number;
    barBefore(step: number): number;
}

/** The bar lines of a lane as its background: one repeating gradient per run of bars in one meter. */
export function barLines({ bars }: TimelineGrid, pxPerStep: number): CSSProperties {
    const runs = bars.filter((b, i) => i === 0 || b.steps !== bars[i - 1].steps);
    const gradient = (steps: number) => `repeating-linear-gradient(to right, rgba(255,255,255,0.05) 0 1px, transparent 1px ${steps * pxPerStep}px)`;
    if (runs.length === 1) return { backgroundImage: gradient(runs[0].steps) };
    return {
        backgroundImage: runs.map((r) => gradient(r.steps)).join(', '),
        backgroundPosition: runs.map((r) => `${r.startStep * pxPerStep}px 0`).join(', '),
        backgroundSize: runs.map((r, i) => {
            const end = runs[i + 1]?.startStep;
            return end === undefined ? '100% 100%' : `${(end - r.startStep) * pxPerStep}px 100%`;
        }).join(', '),
        backgroundRepeat: 'no-repeat',
    };
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

export function timelineGrid(map: TempoMap, loopEnd: number, snapTo: 'beat' | 'bar'): TimelineGrid {
    const count = map.gridAt(Math.max(0, loopEnd - 1)).bar + 1 + TAIL_BARS;
    const bars: TimelineBar[] = [];
    let snap = 0;
    for (let bar = 0; bar < count; bar++) {
        const startStep = map.barStartStep(bar);
        const { stepsPerBar, stepsPerBeat, timeSignature } = map.gridAt(startStep);
        bars.push({ bar, startStep, steps: stepsPerBar, timeSignature });
        // In one meter this is its beat or its bar; in several, the largest step that fits them all.
        snap = snapTo === 'beat' && !map.hasMeterEvents ? stepsPerBeat : gcd(snap, snapTo === 'beat' ? gcd(stepsPerBeat, stepsPerBar) : stepsPerBar);
    }
    const isBarLine = (step: number) => map.gridAt(step).startStep === step;
    return {
        bars,
        totalSteps: map.barStartStep(count),
        snap,
        position(step) {
            const grid = map.gridAt(step);
            const inBar = step - grid.startStep;
            return `${grid.bar + 1}.${Math.floor(inBar / grid.stepsPerBeat) + 1}.${(inBar % grid.stepsPerBeat) + 1}`;
        },
        length(steps, start = 0) {
            if (!map.hasMeterEvents) {
                const n = steps / map.gridAt(0).stepsPerBar;
                return Number.isInteger(n) ? plural(n, 'bar') : `${steps} steps`;
            }
            return steps > 0 && isBarLine(start) && isBarLine(start + steps)
                ? plural(map.gridAt(start + steps).bar - map.gridAt(start).bar, 'bar') : `${steps} steps`;
        },
        barAfter: (step) => (map.hasMeterEvents ? map.barStartStep(map.gridAt(step).bar + 1) : step + map.gridAt(0).stepsPerBar),
        barBefore(step) {
            return map.hasMeterEvents ? map.gridAt(Math.max(0, step - 1)).startStep : step - map.gridAt(0).stepsPerBar;
        },
    };
}
