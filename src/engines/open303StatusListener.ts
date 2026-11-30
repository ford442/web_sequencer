/**
 * Worklet status messages that outlive `open303-processor`'s init handshake:
 * the live high-fid CPU/glitch gate, the openrb-338 module's availability,
 * heap growth and the A/B CPU meter. Split out of Open303Oscillator
 * (docs/refactoring/module-size-budget.md).
 */

import { reportTB303ModelFallback } from './TB303Models';
import { reportOpenrb338Playing, reportOpenrb338Unavailable } from './openrb338Status';
import { engineTelemetry } from '../utils/engineTelemetry';

export interface Open303StatusHandlers {
    /** The worklet handed the live high-fid voice back to Stock Open303. */
    onLiveHighFidFallback(reason: string, cpuPercent: number | null): void;
}

/**
 * Listen on `node`'s port. Uses addEventListener so it coexists with the
 * `port.onmessage` handler the init handshake installs. Returns the detach.
 */
export function attachOpen303StatusListener(node: AudioWorkletNode, handlers: Open303StatusHandlers): () => void {
    const onMessage = (event: MessageEvent) => {
        const payload = event.data as { type?: string; data?: Record<string, unknown> } | null;
        if (!payload || typeof payload !== 'object') return;
        const data = payload.data;
        switch (payload.type) {
            case 'hyphon-heap':
                try { engineTelemetry.recordHyphonNativeHeap(data); } catch { /* telemetry optional */ }
                break;
            case 'live-highfid-degraded':
                handlers.onLiveHighFidFallback(
                    String(data?.reason ?? 'CPU budget exceeded'),
                    typeof data?.cpuPercent === 'number' ? data.cpuPercent : null,
                );
                break;
            case 'live-highfid-unavailable':
                handlers.onLiveHighFidFallback(String(data?.reason ?? 'live high-fid unavailable'), null);
                break;
            case 'openrb338-unavailable': { // optional GPL module missing or failed: plays stock, song keeps the id
                const reason = String(data?.reason);
                reportOpenrb338Unavailable(reason);
                reportTB303ModelFallback(String(data?.model), 'stock-open303', reason, 'openrb338');
                break;
            }
            case 'model-changed':
                if (data?.engine === 'openrb338') reportOpenrb338Playing();
                break;
            case 'live-ab-cpu': {
                const stock = data?.stockPercent;
                const highFid = data?.highFidPercent;
                try {
                    engineTelemetry.recordLiveAbCpu({
                        stockPercent: typeof stock === 'number' ? stock : null,
                        highFidPercent: typeof highFid === 'number' ? highFid : null,
                    });
                } catch { /* telemetry optional */ }
                break;
            }
        }
    };
    node.port.addEventListener('message', onMessage);
    return () => node.port.removeEventListener('message', onMessage);
}
