import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduleAtAudioTime } from '../scheduleAtAudioTime';
import { transportClockController } from '../TransportClockController';

/** A context whose clock the test moves; the timers are moved apart from it. */
const context = () => ({ currentTime: 0 });
const asContext = (ctx: { currentTime: number }) => ctx as unknown as BaseAudioContext;

describe('scheduleAtAudioTime', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('runs at the time, or at once when it has come', () => {
        const ctx = context();
        const ran: string[] = [];
        scheduleAtAudioTime(asContext(ctx), 0, () => ran.push('now'));
        scheduleAtAudioTime(asContext(ctx), 0.1, () => ran.push('later'));
        expect(ran).toEqual(['now']);
        vi.advanceTimersByTime(100);
        expect(ran).toEqual(['now', 'later']);
    });

    it('keeps the order when a later step is due while an earlier timer has not run', () => {
        const ctx = context();
        const ran: number[] = [];
        scheduleAtAudioTime(asContext(ctx), 0.1, () => ran.push(1));
        scheduleAtAudioTime(asContext(ctx), 0.1, () => ran.push(2)); // the same step's second update
        // A busy main thread: the audio clock is past both steps, the timers are still waiting.
        ctx.currentTime = 0.3;
        scheduleAtAudioTime(asContext(ctx), 0.225, () => ran.push(3));
        expect(ran).toEqual([1, 2, 3]);
        vi.advanceTimersByTime(1000);
        expect(ran).toEqual([1, 2, 3]);
    });

    it('keeps the order when a later step\'s timer fires first', () => {
        const ctx = context();
        const ran: number[] = [];
        scheduleAtAudioTime(asContext(ctx), 0.1, () => ran.push(1)); // timer in 100 ms
        ctx.currentTime = 0.2; // the audio clock moved in one jump
        scheduleAtAudioTime(asContext(ctx), 0.225, () => ran.push(2)); // timer in 25 ms
        vi.advanceTimersByTime(25);
        expect(ran).toEqual([1, 2]);
        vi.advanceTimersByTime(1000);
        expect(ran).toEqual([1, 2]);
    });

    it('drops what a stopped run left waiting, and does not let it hold up the next', () => {
        const ctx = context();
        const run = vi.spyOn(transportClockController, 'runId', 'get').mockReturnValue(1);
        const ran: string[] = [];
        scheduleAtAudioTime(asContext(ctx), 5, () => ran.push('old'));
        run.mockReturnValue(2);
        scheduleAtAudioTime(asContext(ctx), 1, () => ran.push('new'));
        vi.advanceTimersByTime(1000);
        expect(ran).toEqual(['new']);
        vi.advanceTimersByTime(10_000);
        expect(ran).toEqual(['new']);
    });
});
