/**
 * The freeze action of the arrangement's pattern lanes: render a track to an
 * audio clip (`audio/audioTracks/freezeTrack.ts`, loaded on first use) and say
 * what came of it. One freeze runs at a time.
 */
import { useCallback, useRef, useState } from 'react';
import type { TrackKey } from '../../constants/appDefaults';
import type { StemExportInput } from '../../utils/stemExportTypes';
import { SONG_MODE_TRACKS } from '../../utils/songModeEditing';

export interface TrackFreezeStatus {
    /** `warn`: frozen, but the audio lacks something the live part has. */
    kind: 'idle' | 'busy' | 'done' | 'warn' | 'error';
    text: string;
}

export interface TrackFreezeOptions {
    /** The song as it is now; read when a freeze starts. */
    getInput: () => StemExportInput;
    songMode: boolean;
    activeTrackSlots: Record<TrackKey, number>;
    onPlaced: (clipId: string) => void;
}

export function useTrackFreeze({ getInput, songMode, activeTrackSlots, onPlaced }: TrackFreezeOptions) {
    const [status, setStatus] = useState<TrackFreezeStatus>({ kind: 'idle', text: '' });
    const running = useRef(false);

    const freeze = useCallback(async (track: TrackKey) => {
        if (running.current) return;
        running.current = true;
        const label = SONG_MODE_TRACKS.find((t) => t.key === track)?.label ?? track;
        setStatus({ kind: 'busy', text: `Freezing ${label}…` });
        try {
            const { freezeTrack } = await import('../../audio/audioTracks/freezeTrack');
            const { clipId, trackName, notes } = await freezeTrack({
                input: getInput(), track, songMode, slot: activeTrackSlots[track] ?? 0,
            });
            onPlaced(clipId);
            setStatus({
                kind: notes.length ? 'warn' : 'done',
                text: [`Froze ${label} to ${trackName}; mute ${label} to hear only the clip`, ...notes].join(' · '),
            });
        } catch (err) {
            setStatus({ kind: 'error', text: `${label} not frozen: ${err instanceof Error ? err.message : String(err)}` });
        } finally {
            running.current = false;
        }
    }, [activeTrackSlots, getInput, onPlaced, songMode]);

    return { status, freeze };
}
