import { useEffect } from 'react'
import type { AudioEngine } from '../../types'
import { metronome } from '../../audio/metronome/metronome'
import { transportClockController } from '../../midi/clock/TransportClockController'

/** Connects the metronome to the engine and the transport, and tells it when notes are recorded (#1812). */
export function useMetronome({ audioEngine, isRecording }: { audioEngine: AudioEngine | null; isRecording: boolean }): void {
    const context = audioEngine?.context
    useEffect(() => {
        if (!context) return
        metronome.attach(context)
        transportClockController.setStartRequester(metronome.startRequest)
        return () => {
            transportClockController.setStartRequester(null)
            metronome.detach()
        }
    }, [context])
    useEffect(() => metronome.setRecording('notes', isRecording), [isRecording])
}
