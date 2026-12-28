import { useEffect, useLayoutEffect } from 'react';
import type { MutableRefObject } from 'react';
import type { PartSequence, Pattern, TrackKey } from '../../types';
import { patternStore } from '../../stores/patternStore';
import { bindLockHost } from '../../sequencer/paramLocks/lockHost';
import { motionRecorder } from '../../sequencer/paramLocks/motionRecorder';
import { stepHold } from '../../sequencer/paramLocks/stepHold';
import { trackSequence } from '../../sequencer/stepEdit/stepEdits';

/** Binds the parameter-lock gesture and motion record (src/sequencer/paramLocks) to the live pattern. */
export function useParamLocks({ patternRef, activeSamplerBankRef, setPattern, commitSequence, updateStorageForTrack, motionRecord }: {
    patternRef: MutableRefObject<Pattern>;
    activeSamplerBankRef: MutableRefObject<number>;
    setPattern: (next: Pattern) => void;
    commitSequence: (track: TrackKey, seq: PartSequence) => void;
    updateStorageForTrack: (track: TrackKey, seq: PartSequence | PartSequence[]) => void;
    /** REC is on and the transport runs. */
    motionRecord: boolean;
}): void {
    useLayoutEffect(() => bindLockHost({
        sequence: (track) => trackSequence(patternRef.current, track, activeSamplerBankRef.current),
        commit: commitSequence,
        pattern: () => patternRef.current,
        commitPattern: (next, tracks) => {
            setPattern(next);
            for (const track of tracks) updateStorageForTrack(track, next[track]);
        },
    }), [patternRef, activeSamplerBankRef, setPattern, commitSequence, updateStorageForTrack]);

    // Undo, a peer or a slot switch can change the locks under a held step.
    useEffect(() => patternStore.subscribe(() => stepHold.patternChanged()), []);

    useEffect(() => motionRecorder.setActive(motionRecord), [motionRecord]);
}
