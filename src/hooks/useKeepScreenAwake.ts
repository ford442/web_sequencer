/**
 * The screen stays on while the transport plays, STAGE is open or a timeline
 * take is running. Renders and exports hold it themselves (`keepAwakeWhile`).
 */
import { useEffect, useSyncExternalStore } from 'react';
import { stageStore } from '../stores/stageStore';
import { isTimelineRecording, timelineRecordStore } from '../stores/timelineRecordStore';
import { useValueStore } from '../stores/valueStore';
import { holdScreenAwake } from '../utils/screenWakeLock';

export function useKeepScreenAwake(playing: boolean): void {
    // `export` is only the video export's panel; the export itself holds the screen.
    const stageOpen = useValueStore(stageStore) === 'live';
    const recording = useSyncExternalStore(timelineRecordStore.subscribe, isTimelineRecording);
    const active = playing || stageOpen || recording;
    useEffect(() => (active ? holdScreenAwake() : undefined), [active]);
}
