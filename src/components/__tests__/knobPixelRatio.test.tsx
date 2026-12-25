/** Knobs stay sharp when the window moves between displays, on both paint paths. */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HardwareKnob } from '../HardwareKnob';
import { HardwareModule } from '../HardwareModule';
import { KnobGPUContext } from '../KnobGPUContext';
import { engineDegradationStore } from '../../stores/engineDegradationStore';
import { resetWebGpuProbe } from '../../engines/backends/webgpuProbe';
import {
    fakeDevice, stubCanvasContexts, stubElementBox, stubFrames, stubPixelRatio, stubWebGpu, type FakeDevice,
} from '../../webgpu/__tests__/fakeGraphics';

const SIZE = 40;
const RATIOS = [2, 3, 1.5];

const holographicKnob = () => (
    <HardwareKnob mode="holographic" label="Cutoff" value={0.4} min={0} max={1} onChange={vi.fn()} />
);
const rackKnob = () => (
    <HardwareModule
        title="Test"
        colorHex={[0, 0.7, 1]}
        controls={[{ id: 'cutoff', label: 'Cutoff', x: 0.3, y: 0.5, size: 0.08, value: 0.4 }]}
        onParamChange={vi.fn()}
    />
);

describe.each([
    ['HardwareKnob', holographicKnob],
    ['a rack knob', rackKnob],
])('%s across displays', (_name, knob) => {
    let display: ReturnType<typeof stubPixelRatio>;
    let frames: ReturnType<typeof stubFrames>;
    let restoreBox: () => void;

    beforeEach(() => {
        display = stubPixelRatio(1);
        frames = stubFrames();
        // The knob context has been listening since it was imported; this moves it onto the stub.
        window.dispatchEvent(new Event('resize'));
        frames.run();
        resetWebGpuProbe();
        KnobGPUContext.__resetForTests();
        engineDegradationStore.clear('gpu-knobs');
        restoreBox = stubElementBox(SIZE, SIZE);
    });
    afterEach(() => {
        KnobGPUContext.__resetForTests();
        resetWebGpuProbe();
        restoreBox();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    const canvas2d = (container: HTMLElement) =>
        [...container.querySelectorAll<HTMLCanvasElement>('canvas:not([data-knob-gpu])')].at(-1)!;
    const gpuCanvas = (container: HTMLElement) => container.querySelector<HTMLCanvasElement>('canvas[data-knob-gpu]');

    async function mountOnGpu(device: FakeDevice) {
        stubCanvasContexts();
        stubWebGpu(device);
        const { container } = render(knob());
        await vi.waitFor(() => expect(KnobGPUContext.getStatus()).toBe('active'));
        act(() => frames.run(6));
        return container;
    }

    it('repaints on Canvas2D at 1, 2, 3 and 1.5', () => {
        stubCanvasContexts({ webgpu: false });
        const { container } = render(knob());
        const canvas = canvas2d(container);
        expect(canvas.width).toBe(SIZE);
        const clear = vi.fn();
        (canvas.getContext('2d') as CanvasRenderingContext2D).clearRect = clear;
        for (const ratio of RATIOS) {
            clear.mockClear();
            act(() => display.set(ratio));
            expect(clear).toHaveBeenCalledWith(0, 0, SIZE * ratio, SIZE * ratio);
            expect(canvas.width).toBe(SIZE * ratio);
        }
    });

    it('repaints on WebGPU at 1, 2, 3 and 1.5', async () => {
        const device = fakeDevice();
        const container = await mountOnGpu(device);
        const canvas = gpuCanvas(container)!;
        expect(canvas.width).toBe(SIZE);
        for (const ratio of RATIOS) {
            device.queue.submit.mockClear();
            act(() => display.set(ratio));
            act(() => frames.run());
            expect(device.queue.submit).toHaveBeenCalled();
            expect(canvas.width).toBe(SIZE * ratio);
            act(() => frames.run(4));
        }
    });

    it('swaps in a GPU canvas of its own, once it has drawn', async () => {
        // Hold the compile: the knob must already be painted on Canvas2D.
        const device = fakeDevice();
        let compiled!: () => void;
        const compile = device.createRenderPipelineAsync;
        device.createRenderPipelineAsync = vi.fn(async () => {
            await new Promise<void>((resolve) => {
                compiled = resolve;
            });
            return compile();
        });
        stubCanvasContexts();
        stubWebGpu(device);
        const { container } = render(knob());
        await vi.waitFor(() => expect(device.createRenderPipelineAsync).toHaveBeenCalled());
        const host = canvas2d(container);
        // The browser rule that kept GPU knobs from ever starting on the canvas they had painted.
        expect(host.getContext('2d')).not.toBeNull();
        expect(host.getContext('webgpu')).toBeNull();
        expect(host.style.visibility).toBe('');
        expect(gpuCanvas(container)).toBeNull();

        // Finish both the shared default pipeline and, for the rack, its own material's.
        await vi.waitFor(() => {
            compiled();
            expect(KnobGPUContext.getStatus()).toBe('active');
        });
        act(() => frames.run(3));
        expect(gpuCanvas(container)!.style.visibility).toBe('');
        expect(host.style.visibility).toBe('hidden');
    });

    it('attaches a knob that arrives while the pipeline compiles', async () => {
        const device = fakeDevice();
        let compiled = false;
        const compile = device.createRenderPipelineAsync;
        device.createRenderPipelineAsync = vi.fn(async () => {
            await vi.waitFor(() => expect(compiled).toBe(true));
            return compile();
        });
        stubCanvasContexts();
        stubWebGpu(device);
        const first = render(knob());
        await vi.waitFor(() => expect(device.createRenderPipelineAsync).toHaveBeenCalled());
        const second = render(knob());
        await act(async () => {
            await Promise.resolve();
        });
        expect(KnobGPUContext.getStatus()).not.toBe('degraded');
        compiled = true;
        await vi.waitFor(() => {
            expect(gpuCanvas(first.container)).not.toBeNull();
            expect(gpuCanvas(second.container)).not.toBeNull();
        });
    });

    it('hands back to Canvas2D when the device is lost', async () => {
        const device = fakeDevice();
        const container = await mountOnGpu(device);
        const host = canvas2d(container);
        expect(host.style.visibility).toBe('hidden');
        vi.spyOn(navigator.gpu, 'requestAdapter').mockResolvedValue(null);
        device.lose();
        await vi.waitFor(() => expect(gpuCanvas(container)).toBeNull());
        expect(host.style.visibility).toBe('');
    });

    it('repaints when a crashed GPU process gives the canvas back', () => {
        stubCanvasContexts({ webgpu: false });
        const { container } = render(knob());
        const canvas = canvas2d(container);
        const clear = vi.fn();
        (canvas.getContext('2d') as CanvasRenderingContext2D).clearRect = clear;
        act(() => {
            canvas.dispatchEvent(new Event('contextrestored'));
        });
        expect(clear).toHaveBeenCalledTimes(1);
    });

    it('says so when the GPU knob cannot start', async () => {
        const device = fakeDevice();
        stubCanvasContexts({ webgpu: false });
        stubWebGpu(device);
        const { container } = render(knob());
        await vi.waitFor(() => expect(KnobGPUContext.getStatus()).toBe('degraded'));
        expect(gpuCanvas(container)).toBeNull();
        expect(canvas2d(container).style.visibility).toBe('');
        expect(engineDegradationStore.getIssue('gpu-knobs')?.status).toBe('active');
    });
});
