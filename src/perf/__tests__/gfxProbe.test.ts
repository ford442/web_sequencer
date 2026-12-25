import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { transportPlayhead } from '../../sequencer/transportPlayhead';
import { uiModalsStore } from '../../stores/uiModalsStore';
import { resetGraphicsQualityForTests, setGraphicsQuality } from '../../webgpu/graphicsQuality';
import { startGfxProbe } from '../gfxProbe';

class FakeQueue {
    submitted = 0;
    submit(): void {
        this.submitted += 1;
    }
}

describe('?perf=gfx probe', () => {
    let stop: () => void;
    const report = () => window.__HYPHON_GFX_PERF__!.report();
    const steps = {} as Parameters<typeof transportPlayhead.publish>[1];

    beforeEach(() => {
        localStorage.clear();
        resetGraphicsQualityForTests();
        vi.useFakeTimers();
        vi.stubGlobal('GPUQueue', FakeQueue);
        stop = startGfxProbe();
        // The first window only finds out which scene it is in.
        vi.advanceTimersByTime(1000);
    });

    afterEach(() => {
        stop();
        transportPlayhead.stop();
        uiModalsStore.reset();
        document.body.innerHTML = '';
        vi.unstubAllGlobals();
        vi.useRealTimers();
        localStorage.clear();
        resetGraphicsQualityForTests();
    });

    it('reads zero on an idle page: it asks for no frames itself', () => {
        vi.advanceTimersByTime(5000);
        expect(report()).toEqual([expect.objectContaining({
            scene: 'idle', seconds: 5, frameCallbacksPerSecond: 0, gpuSubmitsPerSecond: 0, scriptMsPerSecond: 0, frameMsP50: null,
        })]);
    });

    it('counts frame callbacks and submits, and still runs them', () => {
        const queue = new FakeQueue();
        let ran = 0;
        const loop = () => {
            ran += 1;
            queue.submit();
            if (ran < 10) requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
        vi.advanceTimersByTime(1000);
        expect(ran).toBe(10);
        expect(queue.submitted).toBe(10);
        const [idle] = report();
        expect(idle).toMatchObject({ frameCallbacksPerSecond: 10, gpuSubmitsPerSecond: 10 });
        expect(idle.frameMsP50).toBeGreaterThan(0);
    });

    it('keeps the scenes and quality levels apart, and drops the window of the change', () => {
        const editor = document.createElement('div');
        editor.setAttribute('aria-label', 'Curve editor for Cutoff');
        document.body.append(editor);
        vi.advanceTimersByTime(3000);
        transportPlayhead.publish(0, steps, 0.125);
        vi.advanceTimersByTime(3000);
        uiModalsStore.setIs3DMode(true);
        vi.advanceTimersByTime(3000);
        setGraphicsQuality('low');
        vi.advanceTimersByTime(3000);
        expect(report().map(({ scene, quality, seconds }) => [scene, quality, seconds])).toEqual([
            ['curve-editor', 'auto', 2],
            ['playing', 'auto', 2],
            ['3d', 'auto', 2],
            ['3d', 'low', 2],
        ]);
        window.__HYPHON_GFX_PERF__!.reset();
        expect(report()).toEqual([]);
    });

    it('puts everything back when stopped', () => {
        const patched = window.requestAnimationFrame;
        stop();
        expect(window.requestAnimationFrame).not.toBe(patched);
        expect(window.__HYPHON_GFX_PERF__).toBeUndefined();
        expect(document.getElementById('gfx-perf')).toBeNull();
    });
});
