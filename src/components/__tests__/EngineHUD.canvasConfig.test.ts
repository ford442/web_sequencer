import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeDevice, stubWebGpu } from '../../webgpu/__tests__/fakeGraphics';
import { configureCanvas, unconfigureCanvas } from '../../webgpu/configureCanvas';
import { probeWebGPU, resetWebGpuProbe } from '../../engines/backends/webgpuProbe';

const rows = () => [...document.querySelectorAll('#engine-hud-root .hud-canvas-config')].map((row) => row.textContent);
const toggle = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'E', ctrlKey: true, shiftKey: true }));

describe('Engine HUD canvas configuration', () => {
    afterEach(() => {
        resetWebGpuProbe();
        vi.unstubAllGlobals();
    });

    it('shows format, colour space and tone mapping of the WebGPU canvases in use', async () => {
        stubWebGpu(fakeDevice());
        await probeWebGPU();
        const device = {} as GPUDevice;
        const context = () => {
            let now: GPUCanvasConfiguration | null = null;
            return { configure: (c: GPUCanvasConfiguration) => { now = c; }, getConfiguration: () => now } as unknown as GPUCanvasContext;
        };
        const knobs = [0, 1].map(() => configureCanvas(document.createElement('canvas'), { device, context: context(), format: 'bgra8unorm' }));
        const stage = configureCanvas(document.createElement('canvas'), {
            device, context: context(), format: 'rgba16float', colorSpace: 'display-p3', toneMapping: 'extended',
        });
        await import('../EngineHUD');
        toggle();
        expect(rows()).toEqual(['Canvas ×2bgra8unorm · srgb · standard', 'Canvas ×1rgba16float · display-p3 · extended']);
        for (const surface of [...knobs, stage]) unconfigureCanvas(surface);
        toggle();
        toggle();
        expect(rows()).toEqual([]);
    });
});
