import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canvasPixelRatio, LOW_QUALITY_MAX_PIXEL_RATIO, subscribeDevicePixelRatio } from '../devicePixelRatio';
import { resetGraphicsQualityForTests, setGraphicsQuality } from '../graphicsQuality';
import { stubPixelRatio } from './fakeGraphics';

describe('subscribeDevicePixelRatio', () => {
    let display: ReturnType<typeof stubPixelRatio>;
    const stops: (() => void)[] = [];
    const subscribe = (listener: (ratio: number) => void) => {
        const stop = subscribeDevicePixelRatio(listener);
        stops.push(stop);
        return stop;
    };

    beforeEach(() => {
        resetGraphicsQualityForTests();
        display = stubPixelRatio(1);
    });
    afterEach(() => {
        stops.splice(0).forEach((stop) => stop());
        resetGraphicsQualityForTests();
        vi.unstubAllGlobals();
    });

    it('hears every change, not only the first away from the starting ratio', () => {
        const heard = vi.fn();
        subscribe(heard);
        for (const ratio of [2, 3, 1.5]) display.set(ratio);
        expect(heard.mock.calls).toEqual([[2], [3], [1.5]]);
    });

    it('shares one media query between listeners and drops it with the last', () => {
        const stopA = subscribe(vi.fn());
        const stopB = subscribe(vi.fn());
        expect(display.listening()).toBe(1);
        display.set(2);
        expect(display.listening()).toBe(1);
        stopA();
        expect(display.listening()).toBe(1);
        stopB();
        expect(display.listening()).toBe(0);
    });

    it('catches a zoom that only fires resize, and ignores a resize at the same ratio', () => {
        const heard = vi.fn();
        subscribe(heard);
        window.dispatchEvent(new Event('resize'));
        expect(heard).not.toHaveBeenCalled();
        vi.stubGlobal('devicePixelRatio', 1.1);
        window.dispatchEvent(new Event('resize'));
        expect(heard.mock.calls).toEqual([[1.1]]);
    });

    it('caps the ratio on low quality and tells listeners when that changes it', () => {
        display.set(3);
        const heard = vi.fn();
        subscribe(heard);
        setGraphicsQuality('low');
        expect(canvasPixelRatio()).toBe(LOW_QUALITY_MAX_PIXEL_RATIO);
        // Still capped on another display: nothing to redraw.
        display.set(2);
        display.set(1);
        setGraphicsQuality('high');
        expect(heard.mock.calls).toEqual([[LOW_QUALITY_MAX_PIXEL_RATIO], [1]]);
    });
});
