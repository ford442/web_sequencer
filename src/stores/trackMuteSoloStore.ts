/**
 * Per-track mute / solo for the eight sequencer tracks and the audio tracks
 * (#1629): one solo mask across both.
 *
 * Part of the song since v7 (#1796): the flags live in the mixer strips
 * (`mixerStore`), so they are saved, shared and undone with them. This is the
 * view of them the step handler reads; it survives pattern and slot switches
 * (nothing here is keyed by pattern).
 *
 * `isAudible` is the single source of truth for the solo mask and is called
 * once per track per step on the audio hot path, so it stays allocation-free.
 */

import React from 'react';
import { MIX_TRACK_KEYS, withStrip } from '../audio/mixer/model';
import type { MixTrackKey, SongMixer } from '../types/song';
import { mixerStore, setMixerStrip } from './mixerStore';

export type { MixTrackKey };

export interface TrackMuteSoloState {
    muted: MixTrackKey[];
    soloed: MixTrackKey[];
    anySoloed: boolean;
}

type Listener = (state: TrackMuteSoloState) => void;

class TrackMuteSoloStore {
    private muted = new Set<MixTrackKey>();
    private soloed = new Set<MixTrackKey>();
    private listeners = new Set<Listener>();

    constructor() {
        this.read(mixerStore.getSnapshot());
        mixerStore.subscribe(() => {
            if (this.read(mixerStore.getSnapshot())) this.notify();
        });
    }

    /** Take the flags from the strips; true when any changed. */
    private read(mixer: SongMixer): boolean {
        let changed = false;
        for (const key of MIX_TRACK_KEYS) {
            const { mute, solo } = mixer[key];
            if (this.muted.has(key) !== mute) {
                changed = true;
                if (mute) this.muted.add(key);
                else this.muted.delete(key);
            }
            if (this.soloed.has(key) !== solo) {
                changed = true;
                if (solo) this.soloed.add(key);
                else this.soloed.delete(key);
            }
        }
        return changed;
    }

    subscribe(listener: Listener): () => void {
        this.listeners.add(listener);
        listener(this.getState());
        return () => this.listeners.delete(listener);
    }

    getState(): TrackMuteSoloState {
        return {
            muted: Array.from(this.muted),
            soloed: Array.from(this.soloed),
            anySoloed: this.soloed.size > 0,
        };
    }

    isMuted(track: MixTrackKey): boolean {
        return this.muted.has(track);
    }

    isSoloed(track: MixTrackKey): boolean {
        return this.soloed.has(track);
    }

    anySoloed(): boolean {
        return this.soloed.size > 0;
    }

    /**
     * The solo mask: if anything is soloed a track sounds iff it is soloed,
     * otherwise it sounds iff it is not muted. Solo therefore wins over mute
     * on a track that is both.
     */
    isAudible(track: MixTrackKey): boolean {
        if (this.soloed.size > 0) return this.soloed.has(track);
        return !this.muted.has(track);
    }

    setMuted(track: MixTrackKey, muted: boolean): void {
        setMixerStrip(track, { mute: muted });
    }

    setSoloed(track: MixTrackKey, soloed: boolean): void {
        setMixerStrip(track, { solo: soloed });
    }

    toggleMute(track: MixTrackKey): void {
        this.setMuted(track, !this.muted.has(track));
    }

    toggleSolo(track: MixTrackKey): void {
        this.setSoloed(track, !this.soloed.has(track));
    }

    /** Unmute and unsolo every channel; the rest of the strips stay. */
    reset(): void {
        mixerStore.set((mixer) =>
            MIX_TRACK_KEYS.reduce((next, key) => withStrip(next, key, { mute: false, solo: false }), mixer));
    }

    private notify(): void {
        const state = this.getState();
        this.listeners.forEach((l) => l(state));
    }
}

export const trackMuteSoloStore = new TrackMuteSoloStore();

export function useTrackMuteSolo(): TrackMuteSoloState {
    const [state, setState] = React.useState<TrackMuteSoloState>(() => trackMuteSoloStore.getState());
    React.useEffect(() => trackMuteSoloStore.subscribe(setState), []);
    return state;
}
