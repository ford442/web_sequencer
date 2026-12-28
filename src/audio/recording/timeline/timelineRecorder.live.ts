/** The app's one `TimelineRecorder`, wired to the browser. A lazy chunk: it loads when a track is armed. */
import { parsePeakFile } from '@/audio/media/peaks';
import { peakCache } from '@/audio/media/peakCache';
import { metronome } from '@/audio/metronome/metronome';
import { transportClockController } from '@/midi/clock/TransportClockController';
import { timelineRecordHost } from '@/stores/timelineRecordStore';
import { openRecordingInput } from '@/utils/audioInputDevice';
import { runInput } from '../liveInput';
import { discardTake, importTake, startTake } from '../takeRecorder';
import { TimelineRecorder } from './TimelineRecorder';

export const timelineRecorder = new TimelineRecorder({
    host: () => timelineRecordHost.current,
    openInput: async (context) => runInput(context, await openRecordingInput()),
    startTake,
    importTake,
    discardTake,
    primePeaks: ({ mediaId, peaks }) => {
        const pyramid = parsePeakFile(peaks);
        if (pyramid) peakCache.prime(mediaId, pyramid);
    },
    setRecording: (on) => metronome.setRecording('audio', on),
    // Not the stop that comes ahead of the start a recording asks for.
    onTransportStop: (cb) => transportClockController.onStop((wasPlaying) => { if (wasPlaying) cb(); }),
});
