/**
 * The BPM field of the transport (#1828): the tempo at the playhead. In a song
 * without tempo events, and while a pattern or the session plays, that is the
 * song's one tempo; otherwise the map's, and setting it edits the event that
 * rules there, or the song's own tempo ahead of the first one. Stopped, the
 * playhead is where PLAY would begin.
 */
import { useSyncExternalStore } from 'react';
import { arrangementPlayhead } from '@/arrangement/playhead';
import { activeRange } from '@/arrangement/songPosition';
import { clampBpm, STEPS_PER_BEAT } from '@/arrangement/tempoMap';
import { putTempoEvent, tempoEventAt } from '@/arrangement/tempoMapEdit';
import { transportPlayhead } from '@/sequencer/transportPlayhead';
import { songModeStore } from './songModeStore';
import { arrangementStore } from './songRecordStore';
import { songTempoMap, subscribeSongTempoMap, tempoMapStore } from './tempoMapStore';
import { transportMixStore } from './transportMixStore';

/** Beat of the song the field speaks of, or null when it speaks of the song's one tempo. */
function beatHere(): number | null {
    if (!songModeStore.ref.current || !songTempoMap().hasTempoEvents) return null;
    const at = arrangementPlayhead.get();
    if (at >= 0) return at / STEPS_PER_BEAT;
    if (transportPlayhead.get().step >= 0) return null;
    return (activeRange(arrangementStore.ref.current, 'loop')?.from ?? 0) / STEPS_PER_BEAT;
}

/** Tempo at the playhead, to a tenth of a BPM. */
export function transportTempo(): number {
    const beat = beatHere();
    const bpm = beat === null ? transportMixStore.getSnapshot().tempo : songTempoMap().bpmAt(beat);
    return Math.round(bpm * 10) / 10;
}

/** Set the tempo at the playhead; a function gets the value it changes. */
export function setTransportTempo(next: number | ((bpm: number) => number)): void {
    const change = (bpm: number) => clampBpm(typeof next === 'function' ? next(bpm) : next);
    const beat = beatHere();
    const event = beat === null ? null : tempoEventAt(tempoMapStore.ref.current, beat);
    if (event) tempoMapStore.set((map) => putTempoEvent(map, { ...event, bpm: change(event.bpm) }));
    else transportMixStore.setTempo(change);
}

function subscribe(listener: () => void): () => void {
    const off = [
        subscribeSongTempoMap(listener), songModeStore.subscribe(listener),
        arrangementPlayhead.subscribe(listener), transportPlayhead.subscribe(listener),
    ];
    return () => off.forEach((stop) => stop());
}

export function useTransportTempo(): number {
    return useSyncExternalStore(subscribe, transportTempo);
}
