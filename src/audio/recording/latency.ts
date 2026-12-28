/**
 * How late a recording is (#1812). The player hears the song
 * `outputLatency` after its context frame, plays along, and the input delivers
 * that some more milliseconds later. A take is placed that much earlier.
 *
 * The browser reports the output's part, and it follows a change of output
 * device. The input's part is measured once per input device and sample rate
 * (`calibrate.ts`), typed in, or, until then, estimated from what the browser
 * says about the input. It is kept in this browser and never in a song: a
 * placed take carries the result as its source offset.
 */
import type { RecordingInput } from '@/utils/audioInputDevice';

export const INPUT_LATENCY_STORAGE_KEY = 'hyphon.inputLatency';

/** Nothing a device does; a stored or typed value past it is a mistake. */
export const MAX_INPUT_LATENCY_MS = 2000;

/**
 * The reported output latency wavers by a little all the time. While it stays
 * this close to what it was during the measurement, the measured round trip
 * stands as it is; a change of output device moves it further.
 */
const OUTPUT_WAVER_MS = 3;

export type InputLatencySource = 'measured' | 'manual' | 'estimate';

export interface RecordingLatency {
    /** From the context to the player's ear. */
    outputMs: number;
    /** From the player's sound to its context frame. */
    inputMs: number;
    /** Where `inputMs` comes from. */
    source: InputLatencySource;
}

/** What is stored per input. `outputMs`: the output's part when it was measured. */
type StoredLatency =
    | { source: 'measured'; ms: number; outputMs: number }
    | { source: 'manual'; ms: number };

type InputIdentity = Pick<RecordingInput, 'label' | 'settings'>;
type LatencyContext = Pick<AudioContext, 'sampleRate' | 'baseLatency'> & { outputLatency?: number };

/** The input as the stored offsets know it: device ids change, its group and label do not. */
export function inputLatencyKey(input: InputIdentity, sampleRate: number): string {
    return `${input.settings.groupId ?? ''}|${input.label}|${sampleRate}`;
}

function readStored(): Record<string, Partial<StoredLatency> | undefined> {
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(INPUT_LATENCY_STORAGE_KEY) ?? '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, Partial<StoredLatency>> : {};
    } catch {
        return {};
    }
}

const isLatency = (ms: unknown): ms is number => typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= MAX_INPUT_LATENCY_MS;

/** Keep a measured or typed value for this input at this rate; null forgets it. */
export function storeInputLatency(input: InputIdentity, sampleRate: number, latency: StoredLatency | null): void {
    const all = readStored();
    const key = inputLatencyKey(input, sampleRate);
    if (latency && isLatency(latency.ms)) all[key] = latency;
    else delete all[key];
    try {
        localStorage.setItem(INPUT_LATENCY_STORAGE_KEY, JSON.stringify(all));
    } catch {
        /* no storage in this browser: takes go by the estimate */
    }
}

/** The output's part, as the browser reports it now (0 before Safari 18.4: a measured input part has it all then). */
export function outputLatencyMs(context: LatencyContext): number {
    return (context.outputLatency || 0) * 1000;
}

/** Both parts for a take recorded now from `input`. */
export function recordingLatency(context: LatencyContext, input: InputIdentity): RecordingLatency {
    const outputMs = outputLatencyMs(context);
    const stored = readStored()[inputLatencyKey(input, context.sampleRate)];
    if (stored && isLatency(stored.ms)) {
        if (stored.source === 'manual') return { outputMs, inputMs: stored.ms, source: 'manual' };
        const then = stored.source === 'measured' && isLatency(stored.outputMs) ? stored.outputMs : outputMs;
        return { outputMs: Math.abs(outputMs - then) < OUTPUT_WAVER_MS ? then : outputMs, inputMs: stored.ms, source: 'measured' };
    }
    const reported = (input.settings as MediaTrackSettings & { latency?: number }).latency ?? 0;
    return { outputMs, inputMs: ((context.baseLatency || 0) + reported) * 1000, source: 'estimate' };
}

/** How many frames earlier than it was captured a take belongs on the timeline. */
export function placementLatencyFrames(context: LatencyContext, input: InputIdentity): number {
    const { outputMs, inputMs } = recordingLatency(context, input);
    return Math.round((outputMs + inputMs) / 1000 * context.sampleRate);
}
