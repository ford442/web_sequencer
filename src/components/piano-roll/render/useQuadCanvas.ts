/**
 * Backend choice and frame loop for a canvas of quads (the piano roll, the
 * arrangement's waveforms).
 *
 * WebGPU through `startGpuCanvasSession` on the shared device (a lost device
 * is rebuilt on the restored one). Canvas2D on a second canvas until the GPU
 * pipeline is ready, while a lost device is replaced, and for good when the
 * probe fails: a canvas that once gave out a `webgpu` context cannot give a 2D
 * one. Show the GPU canvas only for `backend === 'webgpu'`, and hide the other
 * with `visibility`, so both keep the box their backing store is sized from.
 * One `requestAnimationFrame` loop calls `painter.tick` for the canvas's
 * lifetime; the painter decides whether anything needs drawing.
 */
import { useEffect, useState, type RefObject } from 'react';
import { engineDegradationStore } from '@/stores/engineDegradationStore';
import { startGpuCanvasSession } from '@/webgpu/gpuCanvasSession';
import { subscribeDevicePixelRatio } from '@/webgpu/devicePixelRatio';
import {
    createCanvas2dRollRenderer,
    createGpuRollRenderer,
    type QuadRendererOptions,
    type RollBackend,
    type RollRenderer,
} from './rollRenderers';

/** What the loop drives: it owns the renderer and draws when it has something new. */
export interface QuadPainter {
    getRenderer(): RollRenderer | null;
    setRenderer(renderer: RollRenderer | null): void;
    /** Draw on the next tick even if nothing the painter knows of changed. */
    invalidate(): void;
    tick(now: number): boolean;
}

export interface QuadCanvasOptions extends QuadRendererOptions {
    /** `engineDegradationStore` id reported when the canvas falls back to Canvas2D. */
    degradationId: string;
    /** What the degradation report says. */
    fallbackMessage: string;
}

export function useQuadCanvas(
    painter: QuadPainter,
    gpuCanvasRef: RefObject<HTMLCanvasElement | null>,
    canvas2dRef: RefObject<HTMLCanvasElement | null>,
    { degradationId, fallbackMessage, transparent }: QuadCanvasOptions,
): RollBackend | 'pending' {
    const [backend, setBackend] = useState<RollBackend | 'pending'>('pending');

    // WebGPU session on the shared device.
    useEffect(() => {
        const canvas = gpuCanvasRef.current;
        if (!canvas) return;
        return startGpuCanvasSession(canvas, {
            alphaMode: transparent ? 'premultiplied' : 'opaque',
            create: async (device, surface) => {
                const renderer = await createGpuRollRenderer(device, surface, { transparent });
                return {
                    start() {
                        painter.setRenderer(renderer);
                        // Drawn before it is shown, so the swap has no blank frame.
                        painter.tick(performance.now());
                    },
                    dispose() {
                        if (painter.getRenderer() === renderer) painter.setRenderer(null);
                        renderer.dispose();
                    },
                };
            },
            onActive: () => {
                engineDegradationStore.resolve(degradationId);
                setBackend('webgpu');
            },
            onLost: () => setBackend('pending'),
            onUnavailable: (reason) => {
                engineDegradationStore.report({
                    id: degradationId,
                    subsystem: degradationId,
                    category: 'gpu',
                    message: fallbackMessage,
                    reason,
                    status: 'active',
                    activeBackend: 'canvas-2d',
                    requestedBackend: 'webgpu',
                    retryable: false,
                });
                setBackend('canvas2d');
            },
        });
    }, [degradationId, fallbackMessage, gpuCanvasRef, painter, transparent]);

    // Canvas2D until the GPU draws, and whenever it does not.
    const use2d = backend !== 'webgpu';
    useEffect(() => {
        if (!use2d) return;
        const canvas = canvas2dRef.current;
        if (!canvas) return;
        const renderer = createCanvas2dRollRenderer(canvas, { transparent });
        if (!renderer) return;
        painter.setRenderer(renderer);
        return () => {
            if (painter.getRenderer() === renderer) painter.setRenderer(null);
            renderer.dispose();
        };
    }, [use2d, canvas2dRef, painter, transparent]);

    // A new pixel ratio needs a new backing store, though nothing drawn has changed.
    useEffect(() => subscribeDevicePixelRatio(() => painter.invalidate()), [painter]);

    // One frame loop for the canvas's lifetime.
    useEffect(() => {
        if (typeof requestAnimationFrame === 'undefined') return;
        let raf = 0;
        const loop = (now: number) => {
            painter.tick(now);
            raf = requestAnimationFrame(loop);
        };
        raf = requestAnimationFrame(loop);
        return () => cancelAnimationFrame(raf);
    }, [painter]);

    return backend;
}
