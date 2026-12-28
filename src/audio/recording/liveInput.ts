/**
 * An open input, running in the engine's context for as long as it is open.
 *
 * The browser buffers an input between the capture clock and the audio thread,
 * and lines that buffer up anew every time a source node is made for a stream:
 * two takes through two nodes can sit up to a capture buffer (about 10 ms)
 * apart. One node for the calibration and every take after it keeps the latency
 * the same to the sample (#1812). It has to stay connected: a source nobody
 * pulls fills up, drops audio and comes back with another latency.
 */
import type { RecordingInput } from '@/utils/audioInputDevice';
import { RecordingUnsupportedError } from './recordingSupport';

export interface LiveInput extends RecordingInput {
    /** What takes record from. */
    source: AudioNode;
}

/** The stream as a node of `context`. */
export function streamSource(context: AudioContext, stream: MediaStream): MediaStreamAudioSourceNode {
    try {
        return context.createMediaStreamSource(stream);
    } catch (err) {
        // Firefox: an input at another rate than the context cannot be connected.
        throw new RecordingUnsupportedError(
            `this browser cannot connect the input to the ${context.sampleRate} Hz engine (${err instanceof Error ? err.message : String(err)})`,
        );
    }
}

/** Keep `input` running in `context` until it is closed. Closes it when it cannot be connected. */
export function runInput(context: AudioContext, input: RecordingInput): LiveInput {
    let source: MediaStreamAudioSourceNode;
    try {
        source = streamSource(context, input.stream);
    } catch (err) {
        input.close();
        throw err;
    }
    const sink = context.createGain();
    sink.gain.value = 0;
    source.connect(sink);
    sink.connect(context.destination);
    return {
        ...input,
        source,
        close: () => {
            source.disconnect();
            sink.disconnect();
            input.close();
        },
    };
}
