/** Edits to a song's tempo and meter events (#1828). Pure: every one returns the new map, or null when it is empty. */

import type { MeterEvent, SongTempoMap, TempoEvent } from '@/types/song';
import { normalizeTempoMap, type MeterEventInput, type TempoEventInput } from './tempoMap';

type Map = SongTempoMap | null;
type Kind = keyof SongTempoMap;

const EMPTY: SongTempoMap = { tempo: [], meter: [] };

/** Random, not counted up: two people adding an event at once must not pick the same id. */
function newEventId(): string {
    return `tm-${Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0')}`;
}

function put<K extends Kind>(map: Map, kind: K, event: SongTempoMap[K][number], place: (e: SongTempoMap[K][number]) => number): Map {
    const events = (map ?? EMPTY)[kind] as SongTempoMap[K][number][];
    // The edited event wins its place.
    const rest = events.filter((e) => e.id !== event.id && place(e) !== place(event));
    return normalizeTempoMap({ ...(map ?? EMPTY), [kind]: [...rest, event] }) ?? null;
}

/** Add a tempo event, or replace the one with its id. It takes over any other event on its beat. */
export function putTempoEvent(map: Map, event: TempoEventInput): Map {
    const placed = { ...event, id: event.id ?? newEventId(), beat: Math.max(0, event.beat) };
    return put(map, 'tempo', placed, (e) => (e as TempoEvent).beat);
}

/** Add a meter event, or replace the one with its id. It takes over any other event on its bar. */
export function putMeterEvent(map: Map, event: MeterEventInput): Map {
    const placed = { ...event, id: event.id ?? newEventId(), bar: Math.max(0, event.bar) };
    return put(map, 'meter', placed, (e) => (e as MeterEvent).bar);
}

export function removeMapEvent(map: Map, id: string): Map {
    if (!map) return null;
    return normalizeTempoMap({
        tempo: map.tempo.filter((e) => e.id !== id),
        meter: map.meter.filter((e) => e.id !== id),
    }) ?? null;
}

/** The tempo event that rules at `beat`: the last one at or before it. Null: the song's own tempo does. */
export function tempoEventAt(map: Map, beat: number): TempoEvent | null {
    let found: TempoEvent | null = null;
    for (const event of map?.tempo ?? []) if (event.beat <= beat) found = event;
    return found;
}
