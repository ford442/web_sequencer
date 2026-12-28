/// <reference types="@webgpu/types" />
/**
 * Lets pictures stand back for sound on the one GPUQueue.
 *
 * Audio DSP and drawing share a device, and a device has a single queue, so
 * work submitted behind a heavy frame waits for it. DSP submits through
 * {@link submitDsp}; a drawer that can afford to drop frames (STAGE) asks
 * {@link gpuDspActive} first and submits nothing while the answer is yes. A
 * drawer with a loop of its own to stop (the 3D Studio) also asks to be told of
 * each submit ({@link onDspSubmit}).
 */

/** DSP comes in blocks: after one, assume the next is on its way for this long. */
const QUIET_AFTER_MS = 250;

let pending = 0;
let lastSubmit = -Infinity;
const listeners = new Set<() => void>();

/** Call `listener` after each audio submit. It runs on the audio's path: keep it short. */
export function onDspSubmit(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** `queue.submit` for audio work. */
export function submitDsp(queue: GPUQueue, commands: GPUCommandBuffer[]): void {
    pending++;
    lastSubmit = performance.now();
    const done = () => {
        pending--;
    };
    try {
        queue.submit(commands);
    } catch (error) {
        done();
        throw error;
    }
    // A test double may have no completion promise; the quiet time then stands in for it.
    const finished = (queue as Partial<GPUQueue>).onSubmittedWorkDone?.();
    if (finished) finished.then(done, done);
    else done();
    for (const listener of listeners) listener();
}

/** Whether audio work is on the queue, or was a moment ago. */
export function gpuDspActive(now = performance.now()): boolean {
    return pending > 0 || now - lastSubmit < QUIET_AFTER_MS;
}

/** @internal */
export function resetGpuDspGateForTests(): void {
    pending = 0;
    lastSubmit = -Infinity;
    listeners.clear();
}
