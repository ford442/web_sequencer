/**
 * What the 3D Studio does when the browser takes its WebGL context away: wait
 * for it to be restored, or a short while, then start the scene again on a new
 * canvas. A canvas that loses its context again, or cannot make one, before it
 * has proved itself is a failed restart; two in a row and the studio stays on
 * its fallback instead of going round.
 */
import { engineDegradationStore } from '../../stores/engineDegradationStore';
import { noop } from '../../utils/noop';

/** How long to wait for `webglcontextrestored`, which may never come. */
export const RESTORE_WAIT_MS = 2000;
/** A restarted canvas that keeps its context this long has recovered. */
export const STABLE_MS = 10_000;
const MAX_FAILED_RESTARTS = 2;
export const STUDIO_CONTEXT_ISSUE_ID = 'studio3d-webgl';

export interface ContextRecoveryState {
    /** `lost`: a restart is on its way. `failed`: restarting has been given up. */
    status: 'ok' | 'lost' | 'failed';
    /** Part of the canvas's `key`: each step is a new canvas. */
    generation: number;
}

/** What the canvas reports. */
export interface CanvasContextEvents {
    lost: () => void;
    restored: () => void;
    /** No context could be made. True when recovery has it in hand. */
    startFailed: () => boolean;
}

export interface ContextRecovery extends CanvasContextEvents {
    /** The user asks for another go. */
    retry: () => void;
    dispose: () => void;
}

export function createContextRecovery(publish: (state: ContextRecoveryState) => void): ContextRecovery {
    let status: ContextRecoveryState['status'] = 'ok';
    let generation = 0;
    let failures = 0;
    /** The current canvas is a restart that has not proved itself yet. */
    let onTrial = false;
    let cancel = noop;

    const move = (next: ContextRecoveryState['status']) => {
        status = next;
        publish({ status, generation });
    };

    const restart = () => {
        cancel();
        // A hidden page may be refused a context, or lose it at once (phones
        // take it back in the background): wait until it is looked at.
        if (document.hidden) {
            const onVisibility = () => {
                if (!document.hidden) restart();
            };
            document.addEventListener('visibilitychange', onVisibility);
            cancel = () => document.removeEventListener('visibilitychange', onVisibility);
            return;
        }
        onTrial = true;
        const proved = setTimeout(() => {
            onTrial = false;
            failures = 0;
        }, STABLE_MS);
        cancel = () => clearTimeout(proved);
        generation += 1;
        move('ok');
    };

    const lost = () => {
        if (status !== 'ok') return;
        cancel();
        if (onTrial) failures += 1;
        onTrial = false;
        if (failures >= MAX_FAILED_RESTARTS) {
            engineDegradationStore.report({
                id: STUDIO_CONTEXT_ISSUE_ID,
                subsystem: '3D Studio',
                category: 'gpu',
                message: '3D Studio cannot keep its graphics context',
                reason: `WebGL context lost again after ${MAX_FAILED_RESTARTS} restarts`,
                status: 'active',
                activeBackend: 'none',
                requestedBackend: 'webgl',
                retryable: false,
            });
            move('failed');
            return;
        }
        move('lost');
        const wait = setTimeout(restart, RESTORE_WAIT_MS);
        cancel = () => clearTimeout(wait);
    };

    return {
        lost,
        restored() {
            if (status === 'lost') restart();
        },
        startFailed() {
            // A canvas already given up as lost: its replacement is on the way.
            if (status !== 'ok') return true;
            if (!onTrial) return false;
            lost();
            return true;
        },
        retry() {
            failures = 0;
            engineDegradationStore.clear(STUDIO_CONTEXT_ISSUE_ID);
            restart();
        },
        dispose() {
            cancel();
            cancel = noop;
        },
    };
}
