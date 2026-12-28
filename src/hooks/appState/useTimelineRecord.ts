import { useCallback, useEffect, useRef, useSyncExternalStore, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { AudioEngine } from '../../types'
import type { SessionLaunchEngine } from '../../session/SessionLaunchEngine'
import { ensureRunning } from '../../audio/runtime/AudioRuntime'
import { transportClockController } from '../../midi/clock/TransportClockController'
import { isTimelineRecording, timelineRecordHost, timelineRecordStore } from '../../stores/timelineRecordStore'

const loadRecorder = () => import('../../audio/recording/timeline/timelineRecorder.live')

/**
 * What the REC button does (#1812). With an audio track armed it records that
 * track and nothing else; otherwise it is the note and knob recording it always
 * was. A note recording that is on is switched off first. The recorder itself is
 * a lazy chunk.
 */
export function useTimelineRecord(deps: {
    audioEngine: AudioEngine | null;
    /** REC is on for notes. */
    isRecording: boolean;
    setIsRecording: Dispatch<SetStateAction<boolean>>;
    setSchedPlaying: Dispatch<SetStateAction<boolean>>;
    isSongModeActiveRef: RefObject<boolean>;
    setIsSongModeActive: (active: boolean) => void;
    sessionEngineRef: RefObject<SessionLaunchEngine | null>;
}): { isRecording: boolean; setIsRecording: Dispatch<SetStateAction<boolean>> } {
    const { audioEngine, isRecording, setIsRecording, setSchedPlaying, isSongModeActiveRef, setIsSongModeActive, sessionEngineRef } = deps
    const recordingTimeline = useSyncExternalStore(timelineRecordStore.subscribe, isTimelineRecording)
    const notesRef = useRef(isRecording)
    useEffect(() => { notesRef.current = isRecording }, [isRecording])

    const context = audioEngine?.context
    useEffect(() => {
        if (!context) return
        timelineRecordHost.current = {
            context,
            blocked: () => (sessionEngineRef.current?.hasPlaying()
                ? 'Stop the session clips first: a take is recorded against the arrangement.' : null),
            playSong: async () => {
                isSongModeActiveRef.current = true
                setIsSongModeActive(true)
                if (transportClockController.isPlaying()) return
                await ensureRunning('click', context)
                setSchedPlaying(true)
            },
        }
        return () => {
            timelineRecordHost.current = null
            if (timelineRecordStore.getSnapshot().armed) void loadRecorder().then((m) => m.timelineRecorder.dispose())
        }
    }, [context, isSongModeActiveRef, sessionEngineRef, setIsSongModeActive, setSchedPlaying])

    const toggleRecord = useCallback<Dispatch<SetStateAction<boolean>>>((action) => {
        const { armed } = timelineRecordStore.getSnapshot()
        if (armed && !notesRef.current) void loadRecorder().then((m) => m.timelineRecorder.toggle())
        else setIsRecording(action)
    }, [setIsRecording])

    return { isRecording: isRecording || recordingTimeline, setIsRecording: toggleRecord }
}
