/** Whether the 3D Studio should be standing back for audio on the GPU. */
import { gpuDspActive, onDspSubmit } from '../../webgpu/gpuDspGate';

/** DSP has to stay off the GPU this long before the studio animates again. */
export const DSP_HOLD_MS = 250;
/** How often to ask while holding: nothing reports that the queue has gone quiet. */
const CHECK_MS = 50;

/**
 * Report `true` when audio work is submitted (or is already on the GPU), and
 * `false` once `gpuDspActive()` has said no for {@link DSP_HOLD_MS}. Only
 * changes are reported. Returns the way to stop watching.
 */
export function watchDspHold(onChange: (held: boolean) => void): () => void {
    let held = false;
    let quietSince: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const check = (): void => {
        clearTimeout(timer);
        const now = performance.now();
        const active = gpuDspActive(now);
        quietSince = active ? null : quietSince ?? now;
        const next = active || (held && now - (quietSince ?? now) < DSP_HOLD_MS);
        if (next !== held) {
            held = next;
            onChange(held);
        }
        if (held) timer = setTimeout(check, CHECK_MS);
    };

    const unsubscribe = onDspSubmit(check);
    check();
    return () => {
        unsubscribe();
        clearTimeout(timer);
    };
}
