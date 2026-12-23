/**
 * When the knobs leave the GPU: the status a knob reads to pick its renderer
 * (anything but an attached slot paints on Canvas2D) and what the user is told.
 */

import { engineDegradationStore } from '../../stores/engineDegradationStore';
import { loadingProgressStore } from '../../stores/loadingProgressStore';

export type KnobGpuStatus = 'unavailable' | 'initializing' | 'active' | 'degraded' | 'recovering';

/** Report that the knobs are on the 2D fallback, or retrying the GPU. */
export function reportKnobFallback(reason: string, recovering = false): void {
    engineDegradationStore.report({
        id: 'gpu-knobs',
        subsystem: 'gpu-knobs',
        category: 'gpu',
        message: recovering ? 'GPU knobs recovering…' : 'GPU knobs using 2D fallback',
        reason,
        status: recovering ? 'recovering' : 'active',
        activeBackend: recovering ? 'webgpu-retry' : 'canvas-2d',
        requestedBackend: 'webgpu',
        retryable: true,
    });
}

/** The knobs are back on the GPU. */
export function resolveKnobFallback(): void {
    engineDegradationStore.resolve('gpu-knobs');
    loadingProgressStore.clearRuntimeDegradation('gpu-knobs');
}
