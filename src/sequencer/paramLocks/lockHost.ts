/**
 * Where lock edits read and write the pattern. The gesture, the knob capture
 * and the motion recorder run outside React (pointer, MIDI and clock
 * callbacks); `useParamLocks` binds them to the live pattern here.
 */

import type { PartSequence, Pattern, TrackKey } from '../../types';

export interface LockHost {
    /** The sequence `track` is edited in: for the sampler, the active bank's. */
    sequence(track: TrackKey): PartSequence;
    /** Commit an edit of that sequence: the pattern, and the slot it is stored in. */
    commit(track: TrackKey, seq: PartSequence): void;
    pattern(): Pattern;
    /** Commit an edit across parts. `tracks` are the ones that changed. */
    commitPattern(next: Pattern, tracks: readonly TrackKey[]): void;
}

let bound: LockHost | null = null;

export function bindLockHost(host: LockHost): () => void {
    bound = host;
    return () => {
        if (bound === host) bound = null;
    };
}

export function lockHost(): LockHost | null {
    return bound;
}
