/**
 * Measuring the round trip (#1812): play clicks, record them through the same
 * path a take uses, and find them again by cross-correlation. Needs the output
 * to reach the input: a cable from one to the other, or a microphone held to the
 * speaker or headphone.
 *
 * The click is a short upward sweep: its correlation peak is one sample wide
 * where a plain tick's smears with the speaker. The clicks are lined up on
 * their scheduled frames and averaged before the search, which finds them well
 * under the room's noise, and then each one has to be there on its own: a take
 * of silence or music has a best lag too, but not the same one every time.
 */
import type { DecodedAudio } from '@/audio/media/wav';
import { MAX_INPUT_LATENCY_MS, outputLatencyMs } from './latency';
import type { LiveInput } from './liveInput';
import type { StartTakeOptions, TakeSession } from './takeRecorder';

const CLICKS = 6;
const CLICK_SECONDS = 0.01;
const CLICK_GAIN = 0.5;
/** Longest round trip looked for. */
const SEARCH_SECONDS = 0.6;
/** The clicks are further apart than the search is long, so none is taken for the next. */
const SPACING_SECONDS = 0.7;
/** A click counts when its own best match is this close to the common one. */
const AGREE_SECONDS = 0.001;

/** The test click: a windowed sweep from 700 Hz to 9 kHz. */
export function calibrationClick(sampleRate: number): Float32Array<ArrayBuffer> {
    const n = Math.round(CLICK_SECONDS * sampleRate);
    const [f0, f1] = [700, 9000];
    return Float32Array.from({ length: n }, (_, i) => {
        const t = i / sampleRate;
        const phase = 2 * Math.PI * (f0 * t + ((f1 - f0) * t * t) / (2 * CLICK_SECONDS));
        return Math.sin(phase) * Math.sin((Math.PI * (i + 0.5)) / n) ** 2;
    });
}

/** The lag at which `signal` matches `template` best, either way up. */
export function bestLag(signal: Float32Array, template: Float32Array, lags: number): number {
    let best = 0;
    let bestScore = -1;
    let energy = 0;
    for (let i = 0; i < template.length; i++) energy += signal[i] * signal[i];
    for (let lag = 0; lag < lags; lag++) {
        let sum = 0;
        for (let i = 0; i < template.length; i++) sum += signal[lag + i] * template[i];
        // Normalised, so a loud noise elsewhere does not beat a quiet click.
        const score = (sum * sum) / (energy + 1e-9);
        if (score > bestScore) {
            bestScore = score;
            best = lag;
        }
        const leaving = signal[lag];
        const entering = signal[lag + template.length] ?? 0;
        energy = Math.max(0, energy + entering * entering - leaving * leaving);
    }
    return best;
}

/**
 * How many frames after their scheduled ones the clicks were recorded; null when
 * most of them are not where the others are. `expected` counts from the
 * recording's first frame.
 */
export function measureRoundTrip(recorded: Float32Array, expected: readonly number[], sampleRate: number): number | null {
    const click = calibrationClick(sampleRate);
    const lags = Math.round(SEARCH_SECONDS * sampleRate);
    const windows = expected.map((at) => {
        const window = new Float32Array(lags + click.length);
        window.set(recorded.subarray(Math.max(0, at), Math.max(0, at + window.length)), Math.max(0, -at));
        return window;
    });
    const mean = new Float32Array(lags + click.length);
    for (const window of windows) for (let i = 0; i < mean.length; i++) mean[i] += window[i] / windows.length;
    if (mean.every((v) => v === 0)) return null;
    const lag = bestLag(mean, click, lags);
    const near = AGREE_SECONDS * sampleRate;
    const agreeing = windows.filter((w) => Math.abs(bestLag(w, click, lags) - lag) <= near).length;
    return agreeing * 3 >= windows.length * 2 ? lag : null;
}

export interface CalibrationDeps {
    startTake: (options: StartTakeOptions) => Promise<TakeSession>;
    decodeTake: (id: string) => Promise<DecodedAudio>;
}

/**
 * Play and record the clicks; resolves with the two parts of the round trip in
 * ms. Throws with what to do when the clicks did not come back. The result is
 * exact for takes from this `input`, and good to a capture buffer for the same
 * device opened again (`liveInput.ts`).
 */
export async function calibrateInput(context: AudioContext, input: LiveInput, deps: CalibrationDeps): Promise<{ inputMs: number; outputMs: number }> {
    const rate = context.sampleRate;
    const take = await deps.startTake({ context, input, purpose: 'calibration' });
    try {
        const first = await take.started;
        const click = calibrationClick(rate);
        const buffer = new AudioBuffer({ length: click.length, numberOfChannels: 1, sampleRate: rate });
        buffer.copyToChannel(click, 0);
        const gain = context.createGain();
        gain.gain.value = CLICK_GAIN;
        gain.connect(context.destination);
        const begin = Math.ceil((context.currentTime + 0.15) * rate);
        const scheduled = Array.from({ length: CLICKS }, (_, i) => begin + Math.round(i * SPACING_SECONDS * rate));
        for (const frame of scheduled) {
            const source = context.createBufferSource();
            source.buffer = buffer;
            source.connect(gain);
            source.start(frame / rate);
        }
        // The output's part as it was while the clicks played.
        const outputBefore = outputLatencyMs(context);
        await take.stop(scheduled[CLICKS - 1] + Math.ceil((SEARCH_SECONDS + CLICK_SECONDS) * rate));
        const outputMs = (outputBefore + outputLatencyMs(context)) / 2;
        gain.disconnect();
        const { channels } = await deps.decodeTake(take.id);
        const expected = scheduled.map((frame) => frame - first);
        const trips = channels.flatMap((ch) => measureRoundTrip(ch, expected, rate) ?? []);
        if (trips.length === 0) {
            throw new Error('The clicks did not come back. Connect the output to the input with a cable, or hold the microphone to the speaker, and turn the input up.');
        }
        const inputMs = Math.min(...trips) / rate * 1000 - outputMs;
        if (Math.abs(inputMs) > MAX_INPUT_LATENCY_MS) throw new Error('The measured latency is not plausible. Try again.');
        return { inputMs, outputMs };
    } finally {
        // Deletes the file, finished or not.
        await take.abort().catch(() => undefined);
    }
}
