/// <reference types="@webgpu/types" />
/**
 * One way to put a canvas on the shared GPUDevice.
 *
 * Every WebGPU canvas in the app (knobs, scope, curve editor, piano roll)
 * goes through `configureCanvas`, so they agree on three things that used to
 * differ per call site:
 *
 * - **Backing-store size.** `canvas.width/height` track the CSS box ×
 *   `canvasPixelRatio()`. Changing the size after `configure()` without
 *   reconfiguring leaves the swapchain at the old size, which Chromium
 *   composites 1:1 from the bottom-left (the knob drawn up/right of its hit
 *   box). `syncCanvasSize` resizes *and* reconfigures.
 * - **Alpha.** `premultiplied` by default — every GPU canvas here is drawn
 *   over the panel behind it. A canvas that always clears opaque says so.
 * - **Colour space.** `srgb` unless asked otherwise, so a GPU canvas matches
 *   the CSS/Canvas2D colours around it.
 * - **Tone mapping.** `standard` (clipped at SDR white) unless asked otherwise.
 *   `extended` lets a float canvas go brighter on an HDR display; `toneMapping`
 *   on the result says what the browser really gave.
 */

import { canvasPixelRatio } from './devicePixelRatio';

export interface CanvasBufferSize {
    w: number;
    h: number;
}

/** Backing-store size for `canvas`: CSS box × pixel ratio, at least 1×1. */
export function canvasBufferSize(canvas: HTMLCanvasElement, dpr: number = canvasPixelRatio()): CanvasBufferSize {
    const cssW = canvas.clientWidth > 0 ? canvas.clientWidth : canvas.width;
    const cssH = canvas.clientHeight > 0 ? canvas.clientHeight : canvas.height;
    return {
        w: Math.max(1, Math.floor(cssW * dpr)),
        h: Math.max(1, Math.floor(cssH * dpr)),
    };
}

/** `navigator.gpu.getPreferredCanvasFormat()`, or the common default off-browser. */
export function preferredCanvasFormat(): GPUTextureFormat {
    const gpu = typeof navigator !== 'undefined' ? navigator.gpu : undefined;
    try {
        return gpu?.getPreferredCanvasFormat?.() ?? 'bgra8unorm';
    } catch {
        return 'bgra8unorm';
    }
}

export interface CanvasConfig {
    device: GPUDevice;
    alphaMode?: GPUCanvasAlphaMode;
    colorSpace?: PredefinedColorSpace;
    format?: GPUTextureFormat;
    toneMapping?: GPUCanvasToneMappingMode;
    /** An already-acquired context (callers that keep one per slot). */
    context?: GPUCanvasContext | null;
}

export interface ConfiguredCanvas {
    canvas: HTMLCanvasElement;
    context: GPUCanvasContext;
    device: GPUDevice;
    format: GPUTextureFormat;
    alphaMode: GPUCanvasAlphaMode;
    colorSpace: PredefinedColorSpace;
    /** What is in effect: `standard` also when `extended` was asked for and the browser has none. */
    toneMapping: GPUCanvasToneMappingMode;
    /** Backing-store size the swapchain was last configured at. */
    width: number;
    height: number;
}

/** Every canvas configured now, for the Engine HUD. */
const configured = new Set<ConfiguredCanvas>();

function applyConfiguration(target: ConfiguredCanvas): void {
    const { context, device, format, alphaMode, colorSpace, toneMapping } = target;
    const plain: GPUCanvasConfiguration = { device, format, alphaMode, colorSpace };
    // Without the member the mode is `standard`, in every implementation.
    target.toneMapping = 'standard';
    if (toneMapping === 'standard') {
        context.configure(plain);
        return;
    }
    try {
        context.configure({ ...plain, toneMapping: { mode: toneMapping } });
    } catch {
        context.configure(plain);
        return;
    }
    // An implementation without tone mapping ignores the member, and leaves it out here.
    target.toneMapping = context.getConfiguration?.()?.toneMapping?.mode ?? 'standard';
}

/**
 * Size `canvas` to its CSS box × DPR and configure it on `device`. Returns
 * null when the canvas has no `webgpu` context (already holds a 2D one, or
 * the browser lacks WebGPU).
 */
export function configureCanvas(canvas: HTMLCanvasElement, config: CanvasConfig): ConfiguredCanvas | null {
    const context = config.context ?? (canvas.getContext('webgpu') as GPUCanvasContext | null);
    if (!context) return null;
    const { w, h } = canvasBufferSize(canvas);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const target: ConfiguredCanvas = {
        canvas,
        context,
        device: config.device,
        format: config.format ?? preferredCanvasFormat(),
        alphaMode: config.alphaMode ?? 'premultiplied',
        colorSpace: config.colorSpace ?? 'srgb',
        toneMapping: config.toneMapping ?? 'standard',
        width: w,
        height: h,
    };
    applyConfiguration(target);
    configured.add(target);
    return target;
}

/**
 * Configure again at the size the canvas has now, with `change` applied. The
 * canvas is empty until something is drawn: draw in the same task.
 */
export function reconfigureCanvas(
    target: ConfiguredCanvas,
    change: Pick<CanvasConfig, 'format' | 'colorSpace' | 'toneMapping'> = {},
): void {
    Object.assign(target, change);
    target.width = target.canvas.width;
    target.height = target.canvas.height;
    applyConfiguration(target);
}

/** The different set-ups in use now, as `format · colour space · tone mapping`, with how many canvases have each. */
export function configuredCanvasSummary(): Map<string, number> {
    const summary = new Map<string, number>();
    for (const { format, colorSpace, toneMapping } of configured) {
        const label = `${format} · ${colorSpace} · ${toneMapping}`;
        summary.set(label, (summary.get(label) ?? 0) + 1);
    }
    return summary;
}

/**
 * Keep the swapchain in lockstep with the CSS box. Call once per frame before
 * `getCurrentTexture()`; returns true when it resized (and reconfigured).
 */
export function syncCanvasSize(target: ConfiguredCanvas): boolean {
    const { w, h } = canvasBufferSize(target.canvas);
    if (target.canvas.width === w && target.canvas.height === h && target.width === w && target.height === h) {
        return false;
    }
    if (target.canvas.width !== w) target.canvas.width = w;
    if (target.canvas.height !== h) target.canvas.height = h;
    target.width = w;
    target.height = h;
    applyConfiguration(target);
    return true;
}

/** Detach from the device (call when the device is lost or the canvas unmounts). */
export function unconfigureCanvas(target: ConfiguredCanvas | null | undefined): void {
    if (!target) return;
    configured.delete(target);
    try {
        target.context.unconfigure?.();
    } catch {
        /* a context from a lost device may already be unusable */
    }
}
