/** The parameter locks one transport step plays with, per track (docs/automation.md, "Parameter locks"). */

import { TRACK_KEYS } from '../../constants';
import type { Pattern, TrackKey } from '../../types';
import { locksAt, type LockValues } from '../../sequencer/paramLocks/locks';
import { trackLoopLength, type SongMeter } from '../../utils/songMeter';

export type StepLocks = Record<Exclude<TrackKey, 'sampler'>, LockValues | null> & {
    /** Per bank. */
    sampler: readonly (LockValues | null)[];
};

const NO_BANKS: readonly null[] = [];

export const NO_STEP_LOCKS: StepLocks = {
    partA: null, partB: null, bass2: null, kick: null, snare: null, closedHat: null, openHat: null, sampler: NO_BANKS,
};

/** Tracks with a lock on this step or the last: their knobs are sent on the step's frame (`SynthNoteParams.knobsAt`). */
export type LockEdges = Readonly<Partial<Record<TrackKey, boolean>>>;

export function resolveStepLocks(
    pattern: Pattern,
    trackStep: (key: TrackKey) => number,
    meter: Pick<SongMeter, 'stepCount' | 'trackLengths'>,
): StepLocks {
    let out: StepLocks | null = null;
    for (let i = 0; i < TRACK_KEYS.length; i++) {
        const key = TRACK_KEYS[i];
        if (key === 'sampler') {
            if (!pattern.sampler.some((bank) => bank?.locks)) continue;
            const loop = trackLoopLength(meter, key);
            (out ??= { ...NO_STEP_LOCKS }).sampler = pattern.sampler.map((bank) => locksAt(bank, trackStep(key), loop));
        } else if (pattern[key]?.locks) {
            const locks = locksAt(pattern[key], trackStep(key), trackLoopLength(meter, key));
            if (locks) (out ??= { ...NO_STEP_LOCKS })[key] = locks;
        }
    }
    return out ?? NO_STEP_LOCKS;
}
