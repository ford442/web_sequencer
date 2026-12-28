import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { transportPlayhead } from '../../../sequencer/transportPlayhead';
import { resetGpuDspGateForTests, submitDsp } from '../../../webgpu/gpuDspGate';
import { resetGraphicsQualityForTests, setGraphicsQuality } from '../../../webgpu/graphicsQuality';
import { useStudioQuality } from '../useStudioQuality';

const audioQueue = { submit: () => {} } as unknown as GPUQueue;
const play = () => act(() => {
    transportPlayhead.publish(0, {} as Parameters<typeof transportPlayhead.publish>[1], 0.125);
});

describe('useStudioQuality', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.stubGlobal('devicePixelRatio', 2);
        localStorage.clear();
        resetGraphicsQualityForTests();
        resetGpuDspGateForTests();
    });
    afterEach(() => {
        transportPlayhead.stop();
        vi.unstubAllGlobals();
        vi.useRealTimers();
        localStorage.clear();
        resetGraphicsQualityForTests();
    });

    it('stands back on auto while the transport plays, without stepping the resolution', () => {
        const { result } = renderHook(() => useStudioQuality());
        expect(result.current).toMatchObject({ frameloop: 'always', adaptive: true, dpr: 1.5 });
        play();
        // Not adaptive: no frame-rate monitor, so a studio standing still cannot look fast.
        expect(result.current).toMatchObject({ frameloop: 'demand', adaptive: false, dpr: 1.5 });
        act(() => transportPlayhead.stop());
        expect(result.current).toMatchObject({ frameloop: 'always', adaptive: true, dpr: 1.5 });
    });

    it('keeps animating a playing transport on high, but not audio on the GPU', async () => {
        setGraphicsQuality('high');
        const { result } = renderHook(() => useStudioQuality());
        play();
        expect(result.current.frameloop).toBe('always');
        act(() => submitDsp(audioQueue, []));
        expect(result.current.frameloop).toBe('demand');
        await act(() => vi.advanceTimersByTimeAsync(1000));
        expect(result.current.frameloop).toBe('always');
    });
});
