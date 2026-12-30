/**
 * What two browsers in a room hear, and whether a measurement of it says anything about the room
 * code (tests/collab-webrtc.spec.ts; docs/collab.md, "Playing together").
 *
 * A browser's own account of its output, `getOutputTimestamp()`, ties its audio clock to the
 * machine's clock. While the machine is busy that relation moves, by tens of milliseconds, and no
 * start planned before it moved can be in time. So each step is noted together with the relation
 * ("output": milliseconds on the machine's clock of audio time 0), which the room's own nudges do
 * not change, and a measurement counts only where both relations held still.
 */

import { expect, test, type Page } from '@playwright/test';

/** Two browsers hear one step at most this far apart. */
export const APART_MS = 10;
/** As in roomTransport.ts: what the room leaves uncorrected, and how long it looks before it moves. */
const HOLD_MS = 3;
const HOLD_STEPS = 5;
const MAX_NUDGE_MS = 15;
const MAX_LATE_MS = 100;
/** The steps from the first one on that must agree with the relation the start was planned by. */
const START_STEPS = 3;
/** How long a room that started on a moving output is watched for a quiet stretch. */
const WATCH_MS = 30_000;

export interface HeardStep {
    absStep: number;
    /** When it comes out of the speaker, on the machine's clock. */
    at: number;
    /** When it comes out of the speaker, on the audio clock: the clock worklet's own time. */
    audioTime: number;
    /** `at` less `audioTime`: the output's relation at the time the step was scheduled. */
    output: number;
}

declare global {
    interface Window {
        __heard?: HeardStep[];
        /** The output's relation each time the clock worklet was started at a planned time. */
        __plans?: number[];
        __clockPort?: MessagePort;
    }
}

/**
 * Init script. Notes when each step the clock worklet schedules will be heard, from the browser's
 * own account of its output and not from anything the room code measures.
 */
export function listenToClock(): void {
    const heard: HeardStep[] = (window.__heard = []);
    window.__plans = [];
    const Native = window.AudioWorkletNode;
    window.AudioWorkletNode = class extends Native {
        constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
            super(context, name, options);
            if (name !== 'clock-processor') return;
            const output = () => {
                const { contextTime = 0, performanceTime = 0 } = (context as AudioContext).getOutputTimestamp();
                return performance.timeOrigin + performanceTime - contextTime * 1000;
            };
            const { port } = this;
            window.__clockPort = port;
            const post = port.postMessage.bind(port);
            port.postMessage = (message: { type?: string; at?: number }) => {
                if (message.type === 'start' && message.at !== undefined) window.__plans!.push(output());
                post(message);
            };
            port.addEventListener('message', ({ data }: MessageEvent<{ type?: string; audioTime: number; absStep: number }>) => {
                if (data.type !== 'step') return;
                const relation = output();
                heard.push({ absStep: data.absStep, audioTime: data.audioTime, output: relation, at: relation + data.audioTime * 1000 });
            });
        }
    };
}

export const heard = (page: Page) => page.evaluate(() => window.__heard!);

const plans = (page: Page) => page.evaluate(() => window.__plans!);

export const forget = (pages: Page[]) => Promise.all(pages.map((page) => page.evaluate(() => {
    window.__heard!.length = 0;
    window.__plans!.length = 0;
})));

/** A step both heard. */
interface Common {
    absStep: number;
    /** `b` after `a`, in milliseconds. */
    ms: number;
    output: [number, number];
}

function common(a: HeardStep[], b: HeardStep[]): Common[] {
    const inB = new Map(b.map((step) => [step.absStep, step]));
    return a.flatMap((step) => {
        const other = inB.get(step.absStep);
        return other ? [{ absStep: step.absStep, ms: other.at - step.at, output: [step.output, other.output] as [number, number] }] : [];
    });
}

const median = (values: number[]) => [...values].sort((x, y) => x - y)[values.length >> 1];

/** A single reading of the relation can be off by a few milliseconds: take the middle of three. */
function smoothed(steps: Common[]): Common[] {
    return steps.map((step, i) => {
        const near = steps.slice(Math.max(0, i - 1), i + 2);
        return { ...step, output: [0, 1].map((peer) => median(near.map((s) => s.output[peer]))) as [number, number] };
    });
}

/**
 * Each browser holds itself to the run, not to the other: with both up to `MAX_LATE_MS` late (more
 * and it starts again on the next bar) and closing that `MAX_NUDGE_MS` at a time on steps of their
 * own, the gap between them moves about until both have arrived. So long a stretch with neither
 * output moving is what it takes to say that the room did not bring them together.
 */
const ARRIVE_STEPS = (Math.ceil(MAX_LATE_MS / MAX_NUDGE_MS) + 2) * (HOLD_STEPS + 3);

/**
 * Looks for the room coming together: `HOLD_STEPS` steps within `APART_MS` while neither relation
 * moves by more than `HOLD_MS`. 'apart' when both held still for `ARRIVE_STEPS` and it did not.
 */
function together(steps: Common[]): 'together' | 'apart' | 'unknown' {
    const series = smoothed(steps);
    for (let from = 0; from < series.length; from++) {
        const low = [...series[from].output];
        const high = [...series[from].output];
        let close = 0;
        for (let i = from; i < series.length; i++) {
            for (const peer of [0, 1]) {
                low[peer] = Math.min(low[peer], series[i].output[peer]);
                high[peer] = Math.max(high[peer], series[i].output[peer]);
            }
            if (high.some((value, peer) => value - low[peer] > HOLD_MS)) break;
            close = Math.abs(series[i].ms) <= APART_MS ? close + 1 : 0;
            if (close >= HOLD_STEPS) return 'together';
            if (i - from >= ARRIVE_STEPS) return 'apart';
        }
    }
    return 'unknown';
}

/** The verdict of a measurement: false when the outputs never held still long enough for one. */
async function converges(a: Page, b: Page, after: number, what: string): Promise<boolean> {
    let verdict: ReturnType<typeof together> = 'unknown';
    let steps: Common[] = [];
    const until = Date.now() + WATCH_MS;
    while (verdict === 'unknown' && Date.now() < until) {
        await a.waitForTimeout(500);
        steps = common(await heard(a), await heard(b)).filter((step) => step.absStep > after);
        verdict = together(steps);
    }
    const series = steps.map((step) => Math.round(step.ms)).join(' ');
    expect(verdict, `${what}: apart with both outputs steady (ms per step: ${series})`).not.toBe('apart');
    return verdict === 'together';
}

function note(what: string, result: string): void {
    test.info().annotations.push({ type: 'apart', description: `${what}: ${result}` });
    console.log(`[collab-webrtc] ${what}: ${result}`);
}

/**
 * How far apart `a` and `b` hear the first step that both play. Where the start could have been
 * right (the outputs of those who planned it in these steps still are what they planned it by, and
 * the other's has held still since `HOLD_STEPS` before), that step is within `APART_MS`. Where an
 * output moved, the room has to come together as soon as both hold still. False: they never did.
 */
export async function startsTogether(a: Page, b: Page, what: string): Promise<boolean> {
    await expect.poll(async () => common(await heard(a), await heard(b)).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(START_STEPS);
    const series = [await heard(a), await heard(b)];
    const [first] = common(series[0], series[1]);
    expect(first.absStep % 16).toBe(0);
    const moved = await Promise.all([a, b].map(async (page, peer) => {
        const at = series[peer].findIndex((step) => step.absStep === first.absStep);
        const planned = (await plans(page)).at(-1);
        const from = planned === undefined ? Math.max(0, at - HOLD_STEPS) : at;
        const steps = series[peer].slice(from, at + START_STEPS).map((step) => step.output);
        const by = planned ?? median(steps);
        return Math.max(...steps.map((output) => Math.abs(output - by)));
    }));
    const measured = `${first.ms.toFixed(2)} ms at step ${first.absStep}; outputs moved ${moved.map((ms) => ms.toFixed(1)).join(' and ')} ms`;
    if (moved.every((ms) => ms <= HOLD_MS)) {
        note(what, `${measured}: held to ${APART_MS} ms`);
        expect(Math.abs(first.ms), `${what}, ${measured}`).toBeLessThanOrEqual(APART_MS);
        return true;
    }
    const came = await converges(a, b, first.absStep, what);
    note(what, `${measured}: ${came ? 'came together once both held still' : 'SKIPPED, the outputs never held still'}`);
    return came;
}

/**
 * Puts `b`'s clock `ms` late, as an output that skipped would, and waits for the room to bring it
 * back. False: the outputs never held still long enough to tell.
 */
export async function comesBack(a: Page, b: Page, ms: number, what: string): Promise<boolean> {
    const from = common(await heard(a), await heard(b)).at(-1)!.absStep;
    await b.evaluate((by) => window.__clockPort!.postMessage({ type: 'nudge', by }), ms / 1000);
    // The shift has happened: one step of the worklet's own lasted that much longer than the rest.
    await expect.poll(async () => {
        const steps = (await heard(b)).filter((step) => step.absStep >= from);
        const lengths = steps.slice(1).map((step, i) => (step.audioTime - steps[i].audioTime) * 1000);
        return lengths.length > 0 ? Math.max(...lengths) - median(lengths) : 0;
    }).toBeGreaterThan(ms - MAX_NUDGE_MS);
    const shifted = common(await heard(a), await heard(b)).find((step) => step.absStep > from && step.ms > ms / 2);
    // Nobody saw it apart (an output moved the other way): nothing to watch come back.
    const after = shifted?.absStep ?? from + HOLD_STEPS;
    const came = await converges(a, b, after, what);
    note(what, came ? 'came together again' : 'SKIPPED, the outputs never held still');
    return came;
}
