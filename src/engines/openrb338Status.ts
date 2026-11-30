/**
 * Runtime status of the openrb-338 module on this page (#1730).
 *
 * `isOpenrb338ModuleBundled()` is a build-time answer: the build can load the
 * module. Whether it actually did is only known at runtime — a fetch, compile
 * or ABI failure arrives from the 303 worklet as `openrb338-unavailable`. This
 * store keeps the latest such reason so the voice selector shows the stub
 * state, with the real reason, after a failed load, and clears it when a part
 * plays the module after all.
 */

type Listener = () => void;

let failure: string | null = null;
const listeners = new Set<Listener>();

function emit(): void {
    for (const listener of listeners) listener();
}

/** A worklet could not play the module: `reason` says why. */
export function reportOpenrb338Unavailable(reason: string): void {
    if (failure === reason) return;
    failure = reason;
    emit();
}

/** A worklet plays the module. */
export function reportOpenrb338Playing(): void {
    if (failure === null) return;
    failure = null;
    emit();
}

/** Why the module is not playing, or `null` when nothing has failed. */
export function getOpenrb338RuntimeFailure(): string | null {
    return failure;
}

export function subscribeOpenrb338Status(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** Test hook. */
export function resetOpenrb338Status(): void {
    failure = null;
    emit();
}
