import { useEffect, type RefObject } from 'react'
import type { AudioEngine } from '../../types'
import { songRunStart } from '../../arrangement/songPosition'
import { STEPS_PER_BEAT } from '../../arrangement/tempoMap'
import { hasAudio } from '../../audio/audioTracks/audioClips'
import { metronome } from '../../audio/metronome/metronome'
import { songClock } from '../../midi/clock/songClock'
import { transportClockController } from '../../midi/clock/TransportClockController'
import { arrangementStore } from '../../stores/songRecordStore'
import { isTimelineRecording } from '../../stores/timelineRecordStore'
import { songTempoMap } from '../../stores/tempoMapStore'
import { transportMixStore } from '../../stores/transportMixStore'
import { transportGrid } from '../../utils/songMeter'

/**
 * Connects the metronome to the engine and the transport, and tells the clock
 * where a PLAY begins: at the song's start or its loop braces, after the
 * count-in a recording asks for (#1812), on the song's tempo map (#1828).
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
        transportClockController.setTimingPlanner(songClock.planRun)
        songClock.songMode = () => isSongModeActiveRef.current
        transportClockController.setStartRequester(() => {
            const { countInBars } = metronome
            if (!isSongModeActiveRef.current) return { absStep: 0, leadInSec: metronome.leadInSeconds() }
            const arrangement = arrangementStore.ref.current
            const map = songTempoMap()
            // The bars counted are those before the punch, in its own meter.
            const { stepsPerBar } = map.gridAt(arrangement.range?.startStep ?? 0)
            const recording = isTimelineRecording()
            const start = songRunStart(arrangement, { punchIn: recording, countInBars, stepsPerBar })
            return {
                absStep: start.absStep,
                leadInSec: metronome.leadInSeconds(start.countInBars, songClock.active || map.hasMeterEvents
                    ? { grid: { ...transportGrid(transportMixStore.meterRef.current), ...map.gridAt(start.absStep) }, tempo: songClock.active ? map.bpmAt(start.absStep / STEPS_PER_BEAT) : map.baseBpm }
                    : null),
                // A note that starts late sounds late; an audio clip stays in time and loses its beginning.
                onTime: recording || hasAudio(arrangement),
                mapped: songClock.active,
            }
        })
        return () => {
            transportClockController.setStartRequester(null)
            transportClockController.setTimingPlanner(null)
            metronome.detach()
        }
    }, [context, isSongModeActiveRef])
    useEffect(() => metronome.setRecording('notes', isRecording), [isRecording])
}
