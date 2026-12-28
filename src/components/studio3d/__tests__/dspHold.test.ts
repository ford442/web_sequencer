import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetGpuDspGateForTests, submitDsp } from '../../../webgpu/gpuDspGate';
import { DSP_HOLD_MS, watchDspHold } from '../dspHold';

/** A queue whose work is done when the test says so. */
function queue() {
    const waiting: (() => void)[] = [];
    return {
        gpu: {
            submit: () => {},
            onSubmittedWorkDone: () => new Promise<void>((resolve) => waiting.push(resolve)),
        } as unknown as GPUQueue,
        finish: () => waiting.splice(0).forEach((resolve) => resolve()),
    };
}

describe('watchDspHold', () => {
    let stop: () => void = () => {};
    let reports: boolean[];
    const watch = () => {
        stop = watchDspHold((held) => reports.push(held));
    };

    beforeEach(() => {
        vi.useFakeTimers();
        resetGpuDspGateForTests();
        reports = [];
    });
    afterEach(() => {
        stop();
        vi.useRealTimers();
    });

    it('says nothing while no audio work goes to the GPU', async () => {
        watch();
        await vi.advanceTimersByTimeAsync(1000);
        expect(reports).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('holds from the submit until the gate has been quiet for the hold time', async () => {
        const { gpu, finish } = queue();
        watch();
        submitDsp(gpu, []);
        expect(reports).toEqual([true]);

        // A long job: the gate stays closed for as long as it is on the queue.
        await vi.advanceTimersByTimeAsync(2000);
        expect(reports).toEqual([true]);
        finish();

        await vi.advanceTimersByTimeAsync(DSP_HOLD_MS - 1);
        expect(reports).toEqual([true]);
        await vi.advanceTimersByTimeAsync(100);
        expect(reports).toEqual([true, false]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('starts the hold time again when more work arrives', async () => {
        const { gpu, finish } = queue();
        watch();
        submitDsp(gpu, []);
        for (let i = 0; i < 5; i++) {
            await vi.advanceTimersByTimeAsync(400);
            submitDsp(gpu, []);
            finish();
        }
        expect(reports).toEqual([true]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(reports).toEqual([true, false]);
    });

    it('holds at once when it starts watching in the middle of audio work', () => {
        submitDsp(queue().gpu, []);
        watch();
        expect(reports).toEqual([true]);
    });

    it('reports nothing once stopped', async () => {
        watch();
        stop();
        submitDsp(queue().gpu, []);
        await vi.advanceTimersByTimeAsync(1000);
        expect(reports).toEqual([]);
    });
});
