import { onAppError } from '@/utils/globalErrorHandlers'
import { useEffect } from 'react'
import { useAppStateSlice } from '../../contexts/AppStateContext'
import { useUIModalsStore } from '@/stores/uiModalsStore'
import { prefetchOrtWhenIdle } from '@/services/ortRuntime'
import { engineDegradationStore } from '../../stores/engineDegradationStore'
import { useA11yPlaybackAnnouncements } from '../../hooks/useA11yPlaybackAnnouncements'
import { useKeepScreenAwake } from '../../hooks/useKeepScreenAwake'
import { useMediaSession } from '../../hooks/useMediaSession'

const A11Y_KEYS = [
    'isPlaying', 'isAutomationRecording', 'selectedTrack', 'activeTrackSlots',
    'viewMode', 'automationParam', 'isSongModeActive', 'currentSongMeasure',
] as const

/**
 * App-level side effects that need app state but render nothing. Each lives in
 * its own component so the state it watches (the playing measure, say) re-renders
 * only that component — not `App` and everything under it.
 */
export function AppEffects() {
    return (
        <>
            <PlaybackAnnouncements />
            <KeepScreenAwake />
            <MediaKeys />
            <OrtPrefetch />
            <EngineDegradationToasts />
        </>
    )
}

function PlaybackAnnouncements() {
    useA11yPlaybackAnnouncements(useAppStateSlice(A11Y_KEYS))
    return null
}

const AWAKE_KEYS = ['isPlaying'] as const

function KeepScreenAwake() {
    useKeepScreenAwake(useAppStateSlice(AWAKE_KEYS).isPlaying)
    return null
}

const MEDIA_KEYS = [
    'isPlaying', 'isSongModeActive', 'selectedTrack', 'handlePlayToggle', 'handleTrackSlotClick',
    'trackStorageRef', 'activeTrackSlotsRef',
] as const

function MediaKeys() {
    const s = useAppStateSlice(MEDIA_KEYS)
    useMediaSession({
        playing: s.isPlaying,
        songMode: s.isSongModeActive,
        selectedTrack: s.selectedTrack,
        togglePlay: s.handlePlayToggle,
        selectSlot: s.handleTrackSlotClick,
        trackStorageRef: s.trackStorageRef,
        activeTrackSlotsRef: s.activeTrackSlotsRef,
    })
    return null
}

/** Warm the ONNX Runtime chunk once the sequencer is interactive, so the first
 * TTS use is not a cold multi-megabyte fetch. Runs on the idle callback and
 * only after `hasStarted`, so it is off both the first-paint and the
 * user-gesture paths — see prefetchOrtWhenIdle(). */
function OrtPrefetch() {
    const hasStarted = useUIModalsStore((s) => s.hasStarted)
    useEffect(() => {
        if (!hasStarted) return
        prefetchOrtWhenIdle()
    }, [hasStarted])
    return null
}

const TOAST_KEYS = ['showToast'] as const

function EngineDegradationToasts() {
    const { showToast } = useAppStateSlice(TOAST_KEYS)
    useEffect(() => {
        engineDegradationStore.setToastHandler((message, type) => {
            showToast(message, type === 'error' ? 'error' : 'info')
        })
        // Unhandled rejections / panel crashes: tell the user once, keep running.
        let lastAt = 0
        const off = onAppError((rec) => {
            const now = Date.now()
            if (now - lastAt < 8_000) return
            lastAt = now
            showToast(rec.panel ? `${rec.panel} hit an error and was reset — see console` : `Background error: ${rec.message.slice(0, 120)}`, 'error')
        })
        return () => { off(); engineDegradationStore.setToastHandler(null) }
    }, [showToast])
    return null
}
