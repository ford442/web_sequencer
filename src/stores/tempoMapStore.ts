/**
 * The song's tempo and meter events (#1828): `SavedSongData.tempoMap`, null when
 * the song has none. `songTempoMap()` is the musical time they make together
 * with the transport's tempo and time signature, for the audio path and the UI;
 * every reader gets the same object until one of the three changes.
 */

import { useSyncExternalStore } from 'react';
import type { SongTempoMap } from '../types/song';
import { memoTempoMap, type TempoMap } from '../arrangement/tempoMap';
import { transportMixStore } from './transportMixStore';
import { createValueStore } from './valueStore';

export const tempoMapStore = createValueStore<SongTempoMap | null>(null);

const compile = memoTempoMap();

/** Musical time of the arrangement as it is now. */
export function songTempoMap(): TempoMap {
    const { tempo, timeSignature } = transportMixStore.getSnapshot();
    return compile(tempo, timeSignature, tempoMapStore.ref.current);
}

export function subscribeSongTempoMap(listener: () => void): () => void {
    const offEvents = tempoMapStore.subscribe(listener);
    const offTransport = transportMixStore.subscribe(listener);
    return () => {
        offEvents();
        offTransport();
    };
}

export function useSongTempoMap(): TempoMap {
    return useSyncExternalStore(subscribeSongTempoMap, songTempoMap);
}
