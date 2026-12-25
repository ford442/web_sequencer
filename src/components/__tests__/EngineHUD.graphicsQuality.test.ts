import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    GRAPHICS_QUALITY_STORAGE_KEY,
    getGraphicsQuality,
    resetGraphicsQualityForTests,
} from '../../webgpu/graphicsQuality';

const button = (quality: string) =>
    document.querySelector<HTMLButtonElement>(`#engine-hud-root [data-gfx-quality="${quality}"]`)!;

describe('Engine HUD graphics quality', () => {
    beforeEach(async () => {
        localStorage.clear();
        resetGraphicsQualityForTests();
        await import('../EngineHUD');
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'E', ctrlKey: true, shiftKey: true }));
    });
    afterEach(() => {
        localStorage.clear();
        resetGraphicsQualityForTests();
    });

    it('shows the choice, applies it at once and stores it', () => {
        expect(button('auto').getAttribute('aria-pressed')).toBe('true');
        button('low').click();
        expect(getGraphicsQuality()).toBe('low');
        expect(localStorage.getItem(GRAPHICS_QUALITY_STORAGE_KEY)).toBe('low');
        expect(button('low').getAttribute('aria-pressed')).toBe('true');
        expect(button('auto').getAttribute('aria-pressed')).toBe('false');
    });
});
