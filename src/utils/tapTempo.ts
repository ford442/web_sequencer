import { BPM_MAX, BPM_MIN } from '@/shared/rt/clock';

/** Taps further apart than the slowest beat begin a new count. */
const RESET_MS = (60_000 / BPM_MIN) * 1.25;
/** Taps the tempo is averaged over. */
const MAX_TAPS = 8;
/** An interval this far off the average is a new tempo, not an uneven tap. */
const OFF_BY = 0.35;

/** Tempo from taps: the average of the last few intervals, in whole BPM. */
export class TapTempo {
    private taps: number[] = [];

    /** A tap at `ms` (any steady clock). The tempo so far, or null on the first tap. */
    tap(ms: number): number | null {
        const last = this.taps.at(-1);
        if (last !== undefined) {
            const interval = ms - last;
            const average = this.interval();
            if (interval <= 0 || interval > RESET_MS) this.taps = [];
            else if (average !== null && Math.abs(interval - average) > average * OFF_BY) this.taps = [last];
        }
        this.taps = [...this.taps, ms].slice(-MAX_TAPS);
        const interval = this.interval();
        return interval === null ? null : Math.min(BPM_MAX, Math.max(BPM_MIN, Math.round(60_000 / interval)));
    }

    private interval(): number | null {
        const n = this.taps.length;
        return n < 2 ? null : (this.taps[n - 1] - this.taps[0]) / (n - 1);
    }
}
