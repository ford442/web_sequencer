/**
 * Media keys and the lock screen, wired to the app's own transport handler and
 * pattern slots. PLAY / PAUSE / STOP press the transport button; PREVIOUS /
 * NEXT switch every track to the neighbouring pattern slot that holds
 * something. Skip is off in song mode, where the arrangement picks the patterns.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { TRACK_KEYS } from '../constants';
import { liveProject } from '../collab/liveProject';
import type { TrackKey } from '../constants/appDefaults';
import { songTitleStore } from '../stores/songTitleStore';
import { useValueStore } from '../stores/valueStore';
import { setMediaSessionActions, setMediaSessionPlaying, setMediaSessionTitle } from '../utils/mediaSession';
import { adjacentPatternSlot, type TrackStorageMap } from '../utils/trackStorageUtils';

export interface MediaSessionDeps {
    playing: boolean;
    songMode: boolean;
    selectedTrack: TrackKey;
    /** The transport button's handler (`useTransportHandlers`). */
    togglePlay: () => void | Promise<void>;
    /** The pattern slot strip's handler. */
    selectSlot: (track: TrackKey, slot: number) => void;
    trackStorageRef: RefObject<TrackStorageMap>;
    activeTrackSlotsRef: RefObject<Record<TrackKey, number>>;
}

export function useMediaSession(deps: MediaSessionDeps): void {
    const { playing, songMode } = deps;
    const title = useValueStore(songTitleStore);
    const latest = useRef(deps);
    useEffect(() => { latest.current = deps; });
    /** The slot the last skip went to: the selected track may hold nothing there. */
    const skippedTo = useRef<number | null>(null);

    useEffect(() => {
        let toggling = false;
        const toggleWhen = (isPlaying: boolean) => async () => {
            // A second key press while the first still waits on a resume would undo it.
            if (toggling || latest.current.playing !== isPlaying) return;
            toggling = true;
            try {
                await latest.current.togglePlay();
            } finally {
                toggling = false;
            }
        };
        const skip = (direction: 1 | -1) => () => {
            const { selectedTrack, selectSlot, trackStorageRef, activeTrackSlotsRef } = latest.current;
            const storage = trackStorageRef.current;
            const active = activeTrackSlotsRef.current;
            const from = skippedTo.current !== null && Object.values(active).includes(skippedTo.current)
                ? skippedTo.current
                : active[selectedTrack];
            const to = adjacentPatternSlot(storage, from, direction);
            if (to === null) return;
            skippedTo.current = to;
            // One key press, one undo step. A track with nothing in the slot plays on as it was.
            liveProject.beginGesture();
            for (const track of TRACK_KEYS) {
                if (storage[track][to] != null) selectSlot(track, to);
            }
        };
        const pause = toggleWhen(true);
        setMediaSessionActions({
            play: toggleWhen(false),
            pause,
            stop: pause,
            previous: songMode ? undefined : skip(-1),
            next: songMode ? undefined : skip(1),
        });
        return () => setMediaSessionActions(null);
    }, [songMode]);

    useEffect(() => setMediaSessionPlaying(playing), [playing]);
    useEffect(() => setMediaSessionTitle(title), [title]);
}
