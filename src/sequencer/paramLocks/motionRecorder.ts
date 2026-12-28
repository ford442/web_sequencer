/**
 * Motion record: with REC on and the transport running, a knob that moves
 * writes a lock on every step it crosses, instead of moving the patch
 * (docs/automation.md, "Parameter locks").
 */

import { TRACK_KEYS } from '../../constants';
import type { Pattern, TrackKey } from '../../types';
import { trackSequence, withTrackSequence } from '../stepEdit/stepEdits';
import { lockHost } from './lockHost';
import { setLocks } from './locks';

/** A move from a source with no release (MIDI, wheel, arrow keys) counts as still going this long. */
export const MOTION_TAIL_MS = 300;

interface Move { track: TrackKey; param: string; value: number; until: number }

let active = false;
let grabbed = false;
/** The step each track is on, for the tracks that play the sequence being edited. */
const position = new Map<TrackKey, number>();
const moves = new Map<string, Move>();

const now = (): number => performance.now();

export const motionRecorder = {
    setActive(on: boolean): void {
        if (active === on) return;
        active = on;
        position.clear();
        moves.clear();
    },

    /** A panel knob is held down (it keeps writing while it stands still) or let go. */
    grab(on: boolean): void {
        grabbed = on;
        if (!on) moves.clear();
    },

    /** A knob moved. True when the move was recorded: it then does not change the patch. */
    touch(track: TrackKey, param: string, value: number): boolean {
        const step = position.get(track);
        const host = lockHost();
        if (!active || step === undefined || !host) return false;
        moves.set(`${track}:${param}`, { track, param, value, until: grabbed ? Infinity : now() + MOTION_TAIL_MS });
        const seq = host.sequence(track);
        const next = setLocks(track, seq, param, [[step, value]]);
        if (next !== seq) host.commit(track, next);
        return true;
    },

    /**
     * A step is about to play. Writes the knobs still moving onto it, and
     * returns `pattern` with those locks, so the step sounds the way it is
     * recorded. Only parts playing the sequence on screen record.
     */
    advance(pattern: Pattern, bank: number, trackStep: (key: TrackKey) => number): Pattern {
        const host = active ? lockHost() : null;
        if (!host) return pattern;
        for (const key of TRACK_KEYS) {
            const step = trackStep(key);
            if (step >= 0 && trackSequence(pattern, key, bank) === host.sequence(key)) position.set(key, step);
            else position.delete(key);
        }
        let out = pattern;
        for (const [id, { track, param, value, until }] of moves) {
            const step = position.get(track);
            if (until < now() || step === undefined) {
                moves.delete(id);
                continue;
            }
            const seq = host.sequence(track);
            const next = setLocks(track, seq, param, [[step, value]]);
            if (next !== seq) host.commit(track, next);
            out = withTrackSequence(out, track, bank, next);
        }
        return out;
    },
};
