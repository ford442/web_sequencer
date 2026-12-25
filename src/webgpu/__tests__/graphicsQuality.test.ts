import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    getGraphicsQuality, GRAPHICS_QUALITY_STORAGE_KEY, resetGraphicsQualityForTests, setGraphicsQuality,
    subscribeGraphicsQuality,
} from '../graphicsQuality';

describe('graphics quality setting', () => {
    beforeEach(() => {
        localStorage.clear();
        resetGraphicsQualityForTests();
    });
    afterEach(() => {
        localStorage.clear();
        resetGraphicsQualityForTests();
    });

    it('is auto until chosen, then remembered', () => {
        expect(getGraphicsQuality()).toBe('auto');
        setGraphicsQuality('high');
        expect(localStorage.getItem(GRAPHICS_QUALITY_STORAGE_KEY)).toBe('high');
        resetGraphicsQualityForTests();
        expect(getGraphicsQuality()).toBe('high');
    });

    it('reads anything it does not know as auto', () => {
        localStorage.setItem(GRAPHICS_QUALITY_STORAGE_KEY, 'ultra');
        expect(getGraphicsQuality()).toBe('auto');
    });

    it('tells subscribers about a change, once', () => {
        const listener = vi.fn();
        const stop = subscribeGraphicsQuality(listener);
        setGraphicsQuality('low');
        setGraphicsQuality('low');
        expect(listener).toHaveBeenCalledTimes(1);
        stop();
        setGraphicsQuality('auto');
        expect(listener).toHaveBeenCalledTimes(1);
    });
});
