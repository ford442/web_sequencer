/**
 * Redraw a Canvas2D canvas when it needs it: when asked, when its box changes
 * size, when the pixel ratio does, and when its context comes back empty after
 * the browser's GPU process crashed. Requests within a frame become one draw,
 * and the backing store is sized once per change, to whole pixels.
 */
import { canvasBufferSize } from './configureCanvas';
import { subscribeDevicePixelRatio } from './devicePixelRatio';

export interface CanvasRedraw {
    /** Draw on the next frame. */
    request: () => void;
    stop: () => void;
}

/** `draw` gets a context scaled to CSS pixels, cleared, and the size of the canvas in CSS pixels. */
export function startCanvasRedraw(
    canvas: HTMLCanvasElement,
    draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => void,
): CanvasRedraw {
    let frame = 0;
    let drawnWidth = -1;
    let drawnHeight = -1;

    const paint = () => {
        frame = 0;
        const width = canvas.clientWidth;
        const height = canvas.clientHeight;
        drawnWidth = width;
        drawnHeight = height;
        const ctx = width > 0 && height > 0 ? canvas.getContext('2d') : null;
        if (!ctx) return;
        const { w, h } = canvasBufferSize(canvas);
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
        ctx.setTransform(w / width, 0, 0, h / height, 0, 0);
        ctx.clearRect(0, 0, width, height);
        draw(ctx, width, height);
    };
    const request = () => {
        if (frame === 0) frame = requestAnimationFrame(paint);
    };

    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
        // Also called once when it starts observing: nothing to do if that size is already drawn.
        if (canvas.clientWidth !== drawnWidth || canvas.clientHeight !== drawnHeight) request();
    });
    observer?.observe(canvas);
    const stopRatio = subscribeDevicePixelRatio(request);
    canvas.addEventListener('contextrestored', request);
    request();

    return {
        request,
        stop() {
            cancelAnimationFrame(frame);
            observer?.disconnect();
            stopRatio();
            canvas.removeEventListener('contextrestored', request);
        },
    };
}
