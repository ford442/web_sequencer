import { act, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { stubCanvasContexts, stubPixelRatio } from '../../webgpu/__tests__/fakeGraphics';
import { ExpressionLed } from '../ExpressionLed';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

it('repaints the LED at each new pixel ratio, though nothing sounds', () => {
    stubCanvasContexts({ webgpu: false });
    const ratio = stubPixelRatio(1);
    const { container } = render(<ExpressionLed target="synthA" fallbackColor="#fff" size={10} />);
    const canvas = container.querySelector('canvas')!;
    const widths = [canvas.width];
    for (const next of [2, 3, 1.5]) {
        act(() => ratio.set(next));
        widths.push(canvas.width);
    }
    expect(widths).toEqual([10, 20, 30, 15]);
});
