/**
 * The tempo right now, for what is synced to it outside the step handler: the
 * sampler voice's gates, LFOs and envelopes (#1828). The step handler sets it
 * for each step of a song whose tempo changes; otherwise it is the transport's.
 */
import { transportMixStore } from '../stores/transportMixStore';

let mapped: number | null = null;

export const playingTempo = {
    /** Tempo of the step being scheduled, or null to follow the transport. */
    set(bpm: number | null): void {
        mapped = bpm;
    },
    get(): number {
        return mapped ?? transportMixStore.getSnapshot().tempo;
    },
};
