/**
 * The canvas a GPU knob draws on, laid over the Canvas2D one React owns.
 *
 * Two canvases because one cannot do both: a canvas that has given out a `2d`
 * context returns null for `webgpu`, and every knob paints on Canvas2D first
 * so it is never blank while the device and the pipeline get ready. The 2D
 * knob stays on screen until the GPU one has drawn, and comes back when the
 * device goes.
 */

import { configureCanvas, unconfigureCanvas, type ConfiguredCanvas } from '../../webgpu/configureCanvas';

/** Put a GPU canvas over `host`, hidden until `showKnobSurface`. Null without a `webgpu` context. */
export function createKnobSurface(
    host: HTMLCanvasElement,
    device: GPUDevice,
    format: GPUTextureFormat,
): ConfiguredCanvas | null {
    const canvas = host.ownerDocument.createElement('canvas');
    // Same box, shape and stacking as the knob under it, minus its test id.
    canvas.className = host.className;
    canvas.style.cssText = host.style.cssText;
    Object.assign(canvas.style, {
        position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', pointerEvents: 'none', visibility: 'hidden',
    });
    canvas.width = host.width;
    canvas.height = host.height;
    canvas.setAttribute('aria-hidden', 'true');
    canvas.dataset.knobGpu = '';
    host.after(canvas);
    const surface = configureCanvas(canvas, { device, format, alphaMode: 'premultiplied' });
    if (!surface) canvas.remove();
    return surface;
}

/** Swap the drawn GPU canvas in. Same task as its first submit, so no frame shows neither or both. */
export function showKnobSurface(host: HTMLCanvasElement, surface: ConfiguredCanvas): void {
    surface.canvas.style.visibility = '';
    host.style.visibility = 'hidden';
}

/** Give the knob back to its Canvas2D canvas. */
export function releaseKnobSurface(host: HTMLCanvasElement, surface: ConfiguredCanvas): void {
    host.style.visibility = '';
    surface.canvas.remove();
    unconfigureCanvas(surface);
}
