import { timelineRecordStore } from '../stores/timelineRecordStore'
import { useValueStore } from '../stores/valueStore'

/** What a press of REC does now, for its tooltip: an armed audio track takes it over (#1812). */
export function useRecordTitle(isRecording: boolean): string {
    const { armed } = useValueStore(timelineRecordStore)
    if (isRecording) return 'Stop Recording'
    return armed
        ? 'Record the audio input onto the armed track. Notes and knobs are not recorded while a track is armed'
        : 'Toggle Recording'
}
