/**
 * Recording onto the timeline (#1812), as the entry chunk sees it: which audio
 * track is armed and what the recorder is doing. The recorder itself
 * (`audio/recording/timeline/`) is a lazy chunk that writes this store, and
 * listens to the song position through `timelineTap`. Machine-local: neither is
 * part of the song.
 */
import type { AudioTrackKey } from '@/types/song';
import { createValueStore } from './valueStore';

/**
 *   off        no track is armed, or its input is still opening
 *   ready      the input is open: REC records
 *   waiting    REC was pressed; the count-in, the pre-roll or the bar before runs
 *   recording  the take is on the timeline's clock
 *   placing    stopped; the take is being stored and put on the timeline
 */
export type TimelineRecordPhase = 'off' | 'ready' | 'waiting' | 'recording' | 'placing';

export interface TimelineRecordState {
    armed: AudioTrackKey | null;
    phase: TimelineRecordPhase;
    /** While recording: the pass's first song step, and how many passes there have been. */
    fromStep: number;
    pass: number;
    /** What went wrong, or what the user should know about the last take. */
    message: string | null;
}

const IDLE: TimelineRecordState = { armed: null, phase: 'off', fromStep: 0, pass: 0, message: null };

export const timelineRecordStore = createValueStore<TimelineRecordState>(IDLE);

export function patchTimelineRecord(patch: Partial<TimelineRecordState>): void {
    timelineRecordStore.set((prev) => ({ ...prev, ...patch }));
}

/** REC was pressed and the take is not finished: the metronome clicks, the song does not start over. */
export function isTimelineRecording(): boolean {
    const { phase } = timelineRecordStore.getSnapshot();
    return phase === 'waiting' || phase === 'recording';
}

/** Set by the recorder while it runs: the step handler reports every song step as the clock posts it. */
export const timelineTap: { onStep: ((pos: number, time: number) => void) | null } = { onStep: null };

/** What the recorder needs of the app. Set by `useTimelineRecord` while the engine is up. */
export interface TimelineRecordHost {
    readonly context: AudioContext;
    /** Why REC cannot record the timeline now, or null. */
    blocked(): string | null;
    /** Have the transport play the arrangement, from where a PLAY begins if it is stopped. */
    playSong(): Promise<void>;
}

export const timelineRecordHost: { current: TimelineRecordHost | null } = { current: null };
