import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gpuDspActive, resetGpuDspGateForTests, submitDsp } from '../gpuDspGate';

const commands: GPUCommandBuffer[] = [];

beforeEach(() => {
    vi.useFakeTimers();
    resetGpuDspGateForTests();
});
afterEach(() => vi.useRealTimers());

describe('gpuDspGate', () => {
    it('is closed while audio work is on the queue, and for a while after', async () => {
        let finish!: () => void;
        const queue = { submit: vi.fn(), onSubmittedWorkDone: () => new Promise<void>((resolve) => { finish = resolve; }) };
        expect(gpuDspActive()).toBe(false);
        submitDsp(queue as unknown as GPUQueue, commands);
        expect(queue.submit).toHaveBeenCalledWith(commands);
        vi.advanceTimersByTime(1000);
        expect(gpuDspActive()).toBe(true);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(gpuDspActive()).toBe(false);
    });

    it('opens again after a submit that failed or cannot report back', () => {
        const broken = { submit: () => { throw new Error('lost'); } } as unknown as GPUQueue;
        expect(() => submitDsp(broken, commands)).toThrow('lost');
        submitDsp({ submit: vi.fn() } as unknown as GPUQueue, commands);
        expect(gpuDspActive()).toBe(true);
        vi.advanceTimersByTime(300);
        expect(gpuDspActive()).toBe(false);
    });
});
