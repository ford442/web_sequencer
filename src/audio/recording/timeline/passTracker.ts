/**
 * Which song steps a recording covered (#1812): fed every song step as the
 * clock posts it, it says where the recording began, where the loop braces
 * started it over, and where it ended. Pure; `TimelineRecorder` owns the audio.
 *
 * The clock posts a step before it sounds, so the steps seen may be ahead of
 * what was heard. `finish` takes the frame the user stopped at and leaves out
 * whatever had not sounded by then.
 */
import type { SongWrap } from '@/arrangement/songPosition';

export interface PassPlan {
    /** The first step recorded: a given one, or the next that begins a bar. */
    begin: { step: number } | { everySteps: number };
    /** Punch-out: the recording is done when the song reaches this step. */
    end: number | null;
    /** The loop braces: every time the song is back at `from`, a new pass begins. */
    loop: SongWrap | null;
}

/** One pass over the timeline: song steps `[startStep, endStep)`. */
export interface RecordedPass {
    startStep: number;
    endStep: number;
    /** Context frame `startStep` sounded on. */
    startFrame: number;
    /** It ran to the loop's end or the punch-out, not to where the user stopped. */
    complete: boolean;
}

export interface FinishedPasses {
    passes: RecordedPass[];
    /** Context frame the last recorded step began on; null when nothing was recorded. */
    lastStepFrame: number | null;
}

interface SeenStep {
    pos: number;
    frame: number;
}

export class PassTracker {
    private readonly plan: PassPlan;
    private readonly passes: RecordedPass[] = [];
    private open: RecordedPass | null = null;
    /** The recorded steps so far of the pass that is open, or was last: enough of them to undo the early ones. */
    private seen: SeenStep[] = [];

    constructor(plan: PassPlan) {
        this.plan = plan;
    }

    /** The song reached `pos` on context frame `frame`. */
    step(pos: number, frame: number): 'waiting' | 'recording' | 'done' {
        const { begin, end, loop } = this.plan;
        const last = this.seen[this.seen.length - 1];
        if (this.open && end !== null && pos >= end) this.close(end, true);
        else if (this.open && pos !== last.pos + 1) this.close(last.pos + 1, loop !== null && last.pos + 1 === loop.to);
        if (!this.open) {
            if (this.passes.length === 0) {
                const starts = 'step' in begin ? pos === begin.step : pos % begin.everySteps === 0;
                if (!starts) return 'waiting';
            } else if (!loop || pos !== loop.from) {
                return 'done';
            }
            this.open = { startStep: pos, endStep: pos + 1, startFrame: frame, complete: false };
        }
        this.seen.push({ pos, frame });
        if (this.seen.length > 64) this.seen.splice(0, 32);
        return 'recording';
    }

    private close(endStep: number, complete: boolean): void {
        if (!this.open) return;
        this.passes.push({ ...this.open, endStep, complete });
        this.open = null;
    }

    /** Passes that have begun, the open one included. */
    get count(): number {
        return this.passes.length + (this.open ? 1 : 0);
    }

    /** What was recorded by context frame `now`. */
    finish(now: number): FinishedPasses {
        const heard = this.seen.filter((s) => s.frame <= now);
        const last = heard[heard.length - 1];
        const passes = this.passes.filter((p) => p.startFrame <= now);
        if (this.open && this.open.startFrame <= now && last) passes.push({ ...this.open, endStep: last.pos + 1 });
        return { passes, lastStepFrame: passes.length && last ? last.frame : null };
    }
}
