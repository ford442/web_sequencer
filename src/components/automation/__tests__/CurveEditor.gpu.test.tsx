/** The curve editor draws when what it shows changes, and never otherwise. */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CurveEditor } from '../CurveEditor';
import type { UnifiedAutomationLane } from '../../../types';
import { resetWebGpuProbe } from '../../../engines/backends/webgpuProbe';
import {
    fakeDevice, stubCanvasContexts, stubElementBox, stubFrames, stubPixelRatio, stubWebGpu,
} from '../../../webgpu/__tests__/fakeGraphics';

const lane = (value: number): UnifiedAutomationLane => ({
    id: 'lane',
    name: 'Cutoff',
    interpolation: 'linear',
    points: [{ step: 0, value: 0 }, { step: 8, value }],
} as unknown as UnifiedAutomationLane);

describe('CurveEditor on WebGPU', () => {
    let display: ReturnType<typeof stubPixelRatio>;
    let frames: ReturnType<typeof stubFrames>;
    let restoreBox: () => void;

    beforeEach(() => {
        resetWebGpuProbe();
        display = stubPixelRatio(1);
        frames = stubFrames();
        restoreBox = stubElementBox(300, 100);
        stubCanvasContexts();
    });
    afterEach(() => {
        restoreBox();
        resetWebGpuProbe();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    async function open() {
        const device = fakeDevice();
        stubWebGpu(device, fakeDevice());
        const view = render(<CurveEditor lane={lane(1)} totalSteps={16} width={300} height={100} />);
        await vi.waitFor(() => expect(device.queue.submit).toHaveBeenCalledTimes(1));
        return { device, ...view };
    }

    it('submits nothing while idle', async () => {
        const { device } = await open();
        frames.run(120);
        expect(device.queue.submit).toHaveBeenCalledTimes(1);
        expect(frames.pending()).toBe(0);
    });

    it('submits nothing when only the playhead moves', async () => {
        const { device, rerender } = await open();
        const still = lane(1);
        rerender(<CurveEditor lane={still} totalSteps={16} width={300} height={100} playbackStep={0} />);
        frames.run();
        device.queue.submit.mockClear();
        for (let step = 1; step < 16; step++) {
            rerender(<CurveEditor lane={still} totalSteps={16} width={300} height={100} playbackStep={step} />);
            frames.run();
        }
        expect(device.queue.submit).not.toHaveBeenCalled();
    });

    it.each([
        ['the points change', <CurveEditor key="k" lane={lane(0.5)} totalSteps={16} width={300} height={100} />],
        ['the size changes', <CurveEditor key="k" lane={lane(1)} totalSteps={16} width={400} height={100} />],
    ])('draws one frame when %s', async (_what, next) => {
        const device = fakeDevice();
        stubWebGpu(device);
        const { rerender } = render(<CurveEditor key="k" lane={lane(1)} totalSteps={16} width={300} height={100} />);
        await vi.waitFor(() => expect(device.queue.submit).toHaveBeenCalledTimes(1));
        rerender(next);
        frames.run(10);
        expect(device.queue.submit).toHaveBeenCalledTimes(2);
    });

    it('draws at the new size on every pixel ratio change', async () => {
        const { device, container } = await open();
        const canvas = container.querySelector('canvas')!;
        for (const ratio of [2, 3, 1.5]) {
            device.queue.submit.mockClear();
            act(() => display.set(ratio));
            frames.run(10);
            expect(device.queue.submit).toHaveBeenCalledTimes(1);
            expect(canvas.width).toBe(300 * ratio);
        }
    });

    it('draws again on the device that replaces a lost one', async () => {
        const first = fakeDevice();
        const second = fakeDevice();
        stubWebGpu(first, second);
        render(<CurveEditor lane={lane(1)} totalSteps={16} width={300} height={100} />);
        await vi.waitFor(() => expect(first.queue.submit).toHaveBeenCalledTimes(1));
        first.lose();
        await vi.waitFor(() => expect(second.queue.submit).toHaveBeenCalledTimes(1));
        frames.run(10);
        expect(second.queue.submit).toHaveBeenCalledTimes(1);
        expect(first.queue.submit).toHaveBeenCalledTimes(1);
    });
});
