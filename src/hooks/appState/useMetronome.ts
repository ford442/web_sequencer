import { useEffect, type RefObject } from 'react'
import type { AudioEngine } from '../../types'
import { songRunStart } from '../../arrangement/songPosition'
import { hasAudio } from '../../audio/audioTracks/audioClips'
import { metronome } from '../../audio/metronome/metronome'
import { transportClockController } from '../../midi/clock/TransportClockController'
import { arrangementStore } from '../../stores/songRecordStore'
import { isTimelineRecording } from '../../stores/timelineRecordStore'
import { transportMixStore } from '../../stores/transportMixStore'
import { transportGrid } from '../../utils/songMeter'

/**
 * Connects the metronome to the engine and the transport, and tells the clock
 * where a PLAY begins: at the song's start or its loop braces, after the
 * count-in a recording asks for (#1812).
 */
export function useMetronome({ audioEngine, isRecording, isSongModeActiveRef }: {
    audioEngine: AudioEngine | null;
    /** REC is on for notes. */
    isRecording: boolean;
    isSongModeActiveRef: RefObject<boolean>;
}): void {
    const context = audioEngine?.context
    useEffect(() => {
        if (!context) return
        metronome.attach(context)
        transportClockController.setStartRequester(() => {
            const { countInBars } = metronome
            if (!isSongModeActiveRef.current) return { absStep: 0, leadInSec: metronome.leadInSeconds() }
            const { stepsPerBar } = transportGrid(transportMixStore.meterRef.current)
            const arrangement = arrangementStore.ref.current
            const recording = isTimelineRecording()
            const start = songRunStart(arrangement, { punchIn: recording, countInBars, stepsPerBar })
            return {
                absStep: start.absStep,
                leadInSec: metronome.leadInSeconds(start.countInBars),
                // A note that starts late sounds late; an audio clip stays in time and loses its beginning.
                onTime: recording || hasAudio(arrangement),
            }
        })
        return () => {
            transportClockController.setStartRequester(null)
            metronome.detach()
        }
    }, [context, isSongModeActiveRef])
    useEffect(() => metronome.setRecording('notes', isRecording), [isRecording])
}
