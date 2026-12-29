/**
 * Keeps the screen on while there is something on it to watch, or work that a
 * dimmed and locked device would stall: a running transport, STAGE, a timeline
 * take, an offline render or a video export. Callers hold it for as long as
 * their reason lasts; the Screen Wake Lock is kept while anyone does, the tab
 * is visible and the setting is on.
 *
 * The browser drops the lock whenever the tab is hidden, so it is asked for
 * again on the way back. A refusal (battery saver, permissions policy) is not
 * an error and nothing is shown: the screen just times out as it always did.
 */
import { createValueStore } from '../stores/valueStore';
import { noop } from './noop';

export const KEEP_AWAKE_STORAGE_KEY = 'hyphon.keepScreenAwake';

/** The user's switch, on unless turned off. Kept in this browser, not in the song. */
export const keepAwakeSetting = createValueStore<boolean>(() => {
    try {
        return localStorage.getItem(KEEP_AWAKE_STORAGE_KEY) !== 'false';
    } catch {
        return true;
    }
});

export function setKeepScreenAwake(on: boolean): void {
    keepAwakeSetting.set(on);
    try {
        localStorage.setItem(KEEP_AWAKE_STORAGE_KEY, String(on));
    } catch {
        /* storage blocked: the setting lasts for this page */
    }
}

export function supportsScreenWakeLock(): boolean {
    return typeof navigator !== 'undefined' && typeof navigator.wakeLock?.request === 'function';
}

let holds = 0;
let sentinel: WakeLockSentinel | null = null;
let requesting = false;
let detach: () => void = noop;

const wanted = (): boolean => holds > 0 && keepAwakeSetting.getSnapshot() && document.visibilityState === 'visible';

/** Ask for the lock or give it up, whichever the state now calls for. */
function sync(): void {
    if (!wanted()) {
        const held = sentinel;
        sentinel = null;
        held?.release().catch(noop);
        return;
    }
    if (sentinel || requesting || !supportsScreenWakeLock()) return;
    requesting = true;
    navigator.wakeLock.request('screen').then(
        (granted) => {
            requesting = false;
            sentinel = granted;
            granted.addEventListener('release', () => {
                if (sentinel === granted) sentinel = null;
            });
            // No longer wanted by the time it arrived: this releases it.
            sync();
        },
        () => {
            requesting = false;
        },
    );
}

/** Keep the screen on until the returned function is called. */
export function holdScreenAwake(): () => void {
    // Renders also run under Node (scripts), where there is no screen.
    if (typeof document === 'undefined') return noop;
    if (holds++ === 0) {
        document.addEventListener('visibilitychange', sync);
        const unsubscribe = keepAwakeSetting.subscribe(sync);
        detach = () => {
            document.removeEventListener('visibilitychange', sync);
            unsubscribe();
        };
    }
    sync();

    let held = true;
    return () => {
        if (!held) return;
        held = false;
        if (--holds === 0) detach();
        sync();
    };
}

/** Keep the screen on while `work` runs, however it ends. */
export async function keepAwakeWhile<T>(work: () => Promise<T>): Promise<T> {
    const release = holdScreenAwake();
    try {
        return await work();
    } finally {
        release();
    }
}
