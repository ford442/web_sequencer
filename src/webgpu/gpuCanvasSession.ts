/// <reference types="@webgpu/types" />
/**
 * Lifecycle for one canvas drawn on the shared GPUDevice.
 *
 * A canvas consumer supplies `create(device, surface)` — build pipelines and
 * buffers, return something that can `start()` drawing and `dispose()` it all.
 * It may be async, so pipelines compile off the main thread
 * (`create*PipelineAsync`); the consumer keeps its fallback on screen until
 * `onActive`. This module owns the rest: probing, configuring the canvas,
 * tearing down when the device is lost, and calling `create` again with the
 * replacement device when the probe restores one. Nothing built on a lost
 * device is ever reused, and no consumer keeps a dead `GPUDevice` around.
 */
import { onWebGpuDeviceChange, probeWebGPU, type WebGpuProbe } from '../engines/backends/webgpuProbe';
import { configureCanvas, unconfigureCanvas, type ConfiguredCanvas } from './configureCanvas';

export interface GpuCanvasSession {
    /**
     * Called once, just before `onActive`: draw the first frame here. A session
     * whose device went away while it compiled is disposed without starting.
     */
    start?(): void;
    dispose(): void;
}

export interface GpuCanvasSessionOptions {
    /**
     * Build everything for `device`; called again after every device restore.
     * A result that arrives after the canvas stopped, or after its device was
     * lost, is disposed and never becomes active.
     */
    create: (
        device: GPUDevice,
        surface: ConfiguredCanvas,
    ) => GpuCanvasSession | null | Promise<GpuCanvasSession | null>;
    alphaMode?: GPUCanvasAlphaMode;
    colorSpace?: PredefinedColorSpace;
    /** WebGPU unavailable, recovery failed, or `create` threw: show the fallback. */
    onUnavailable?: (reason: string) => void;
    /** A session is running on `device` (first start or after a restore). */
    onActive?: (device: GPUDevice) => void;
    /** The device was lost and a new one may follow: show the fallback meanwhile. */
    onLost?: () => void;
    /** Defaults to the shared probe; injectable for tests. */
    probe?: () => Promise<WebGpuProbe>;
}

/** Start drawing `canvas` on the shared device. Returns the stop function. */
export function startGpuCanvasSession(canvas: HTMLCanvasElement, options: GpuCanvasSessionOptions): () => void {
    let stopped = false;
    /** The live build: `session` is null while `create` is still compiling. */
    let current: { device: GPUDevice; surface: ConfiguredCanvas; session: GpuCanvasSession | null } | null = null;

    const dispose = (session: GpuCanvasSession | null) => {
        try {
            session?.dispose();
        } catch (err) {
            console.error('[webgpu] canvas session dispose threw', err);
        }
    };

    const teardown = () => {
        if (!current) return;
        const { surface, session } = current;
        current = null;
        dispose(session);
        unconfigureCanvas(surface);
    };

    const unavailable = (reason: string) => {
        teardown();
        options.onUnavailable?.(reason);
    };

    const build = async (probe: WebGpuProbe) => {
        if (stopped) return;
        if (!probe.ok || !probe.device) {
            unavailable(probe.reason ?? 'WebGPU unavailable');
            return;
        }
        const device = probe.device;
        if (current?.device === device) return;
        teardown();
        const surface = configureCanvas(canvas, {
            device,
            alphaMode: options.alphaMode,
            colorSpace: options.colorSpace,
        });
        if (!surface) {
            unavailable('canvas has no webgpu context');
            return;
        }
        const mine: NonNullable<typeof current> = { device, surface, session: null };
        current = mine;
        try {
            const session = await options.create(device, surface);
            if (current !== mine) {
                // Stopped, or the device went away, while the pipelines compiled.
                dispose(session);
                return;
            }
            if (!session) {
                unavailable('GPU session declined to start');
                return;
            }
            mine.session = session;
            session.start?.();
            options.onActive?.(device);
        } catch (err) {
            // A build that was already replaced has nothing to report.
            if (current === mine) unavailable(err instanceof Error ? err.message : String(err));
        }
    };

    const unsubscribe = onWebGpuDeviceChange((change) => {
        if (stopped) return;
        if (change.type === 'lost') {
            if (current?.device !== change.device) return;
            teardown();
            options.onLost?.();
        } else if (change.type === 'restored') {
            void build(change.probe);
        } else {
            unavailable(change.probe.reason ?? 'WebGPU unavailable');
        }
    });

    void (options.probe ?? probeWebGPU)().then(build, (err: unknown) => {
        if (!stopped) unavailable(err instanceof Error ? err.message : String(err));
    });

    return () => {
        stopped = true;
        unsubscribe();
        teardown();
    };
}
