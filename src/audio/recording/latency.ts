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

export type InputLatencySource = 'measured' | 'manual' | 'estimate';

export interface InputLatency {
    /** From the player's sound to its context frame, without the output's part. */
    ms: number;
    source: InputLatencySource;
}

type InputIdentity = Pick<RecordingInput, 'label' | 'settings'>;
type LatencyContext = Pick<AudioContext, 'sampleRate' | 'baseLatency'> & { outputLatency?: number };

/** The input as the stored offsets know it: device ids change, its group and label do not. */
export function inputLatencyKey(input: InputIdentity, sampleRate: number): string {
    return `${input.settings.groupId ?? ''}|${input.label}|${sampleRate}`;
}

function readStored(): Record<string, InputLatency> {
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(INPUT_LATENCY_STORAGE_KEY) ?? '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, InputLatency> : {};
    } catch {
        return {};
    }
}

const isLatency = (ms: unknown): ms is number => typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= MAX_INPUT_LATENCY_MS;

/** Keep a measured or typed value for this input at this rate; null forgets it. */
export function storeInputLatency(input: InputIdentity, sampleRate: number, latency: { ms: number; source: 'measured' | 'manual' } | null): void {
    const all = readStored();
    const key = inputLatencyKey(input, sampleRate);
    if (latency && isLatency(latency.ms)) all[key] = { ms: Math.round(latency.ms * 1000) / 1000, source: latency.source };
    else delete all[key];
    try {
        localStorage.setItem(INPUT_LATENCY_STORAGE_KEY, JSON.stringify(all));
    } catch {
        /* no storage in this browser: takes go by the estimate */
    }
}

/** The input's part: stored for this device and rate, else the browser's own numbers. */
export function inputLatency(context: LatencyContext, input: InputIdentity): InputLatency {
    const stored = readStored()[inputLatencyKey(input, context.sampleRate)] as InputLatency | undefined;
    if (stored && isLatency(stored.ms)) return { ms: stored.ms, source: stored.source === 'manual' ? 'manual' : 'measured' };
    const reported = (input.settings as MediaTrackSettings & { latency?: number }).latency ?? 0;
    return { ms: ((context.baseLatency || 0) + reported) * 1000, source: 'estimate' };
}

/** The output's part, as the browser reports it now (Safari does not: 0). */
export function outputLatencyMs(context: LatencyContext): number {
    return (context.outputLatency || 0) * 1000;
}

/** How many frames earlier than it was captured a take belongs on the timeline. */
export function placementLatencyFrames(context: LatencyContext, input: InputIdentity): number {
    return Math.round((outputLatencyMs(context) + inputLatency(context, input).ms) / 1000 * context.sampleRate);
}
