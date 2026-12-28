/**
 * The braces on the arrangement's ruler (#1812). With `loop` on, playback
 * repeats the range; with `punch` on, an audio recording begins and ends with it
 * (`songPosition.ts` has what that makes of the song position).
 *
 * The range is part of the arrangement, so it is undone and shared in a room
 * like any other edit. Exports render the song from its start to its last clip
 * and ignore it.
 */
import type { Arrangement, ArrangementRange, ArrangementRangeMode } from '@/types/song';

const MODES: readonly ArrangementRangeMode[] = ['off', 'loop', 'punch'];

/** Whole steps, at least one long, from step 0 on. Null when `raw` is no range. */
export function normalizeRange(raw: unknown): ArrangementRange | null {
    if (!raw || typeof raw !== 'object') return null;
    const { startStep, endStep, mode } = raw as Record<string, unknown>;
    if (!Number.isFinite(startStep) || !Number.isFinite(endStep)) return null;
    const start = Math.max(0, Math.round(startStep as number));
    const end = Math.round(endStep as number);
    if (end <= start) return null;
    return { startStep: start, endStep: end, mode: MODES.includes(mode as ArrangementRangeMode) ? mode as ArrangementRangeMode : 'off' };
}

/** Set, change or (null) remove the braces. The same arrangement when nothing changes. */
export function setArrangementRange(arrangement: Arrangement, range: ArrangementRange | null): Arrangement {
    const next = range ? normalizeRange(range) : null;
    const now = arrangement.range;
    if (!next) {
        if (!now) return arrangement;
        const rest = { ...arrangement };
        delete rest.range;
        return rest;
    }
    if (now && now.startStep === next.startStep && now.endStep === next.endStep && now.mode === next.mode) return arrangement;
    return { ...arrangement, range: next };
}

export type RangeDragMode = 'new' | 'start' | 'end' | 'move';

/** The braces with the pointer `dx` steps from where it went down. */
export function dragRange(mode: RangeDragMode, from: ArrangementRange, downStep: number, dx: number, unit: number): ArrangementRange {
    const by = Math.round(dx / unit) * unit;
    const { startStep, endStep } = from;
    switch (mode) {
        case 'start': return { ...from, startStep: Math.min(endStep - 1, Math.max(0, startStep + by)) };
        case 'end': return { ...from, endStep: Math.max(startStep + 1, endStep + by) };
        case 'move': {
            const shift = Math.max(-startStep, by);
            return { ...from, startStep: startStep + shift, endStep: endStep + shift };
        }
        case 'new': {
            const a = Math.max(0, Math.min(downStep, downStep + dx));
            const b = Math.max(0, downStep, downStep + dx);
            const start = Math.floor(a / unit) * unit;
            return { ...from, startStep: start, endStep: Math.max(start + unit, Math.ceil(b / unit) * unit) };
        }
    }
}
