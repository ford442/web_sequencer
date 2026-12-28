/** Edits the tempo lane, the ruler and the inspector make to the song's tempo map. Each is one undo step. */
import type { MeterEvent, TempoEvent } from '@/types/song';
import { clampBpm, STEPS_PER_BEAT } from '@/arrangement/tempoMap';
import { putMeterEvent, putTempoEvent } from '@/arrangement/tempoMapEdit';
import { songTempoMap, tempoMapStore } from '@/stores/tempoMapStore';

const roundBpm = (bpm: number): number => clampBpm(Math.round(bpm * 10) / 10);

/** Add a tempo point on `step`, or find the one that is there. Returns its id. */
export function addTempoEvent(step: number, bpm: number): string {
    const beat = Math.max(0, step) / STEPS_PER_BEAT;
    const there = tempoMapStore.ref.current?.tempo.find((e) => e.beat === beat);
    if (there) return there.id;
    tempoMapStore.set((map) => putTempoEvent(map, { beat, bpm: roundBpm(bpm), curve: 'step' }));
    return tempoMapStore.ref.current?.tempo.find((e) => e.beat === beat)?.id ?? '';
}

export function changeTempoEvent(event: TempoEvent, patch: Partial<Omit<TempoEvent, 'id'>>): void {
    const next = { ...event, ...patch };
    next.bpm = roundBpm(next.bpm);
    next.beat = Math.max(0, next.beat);
    if (next.bpm === event.bpm && next.beat === event.beat && next.curve === event.curve) return;
    tempoMapStore.set((map) => putTempoEvent(map, next));
}

/** Add a meter change on `bar`, in the meter that rules there, or find the one that is there. Returns its id. */
export function addMeterEvent(bar: number): string {
    const there = tempoMapStore.ref.current?.meter.find((e) => e.bar === bar);
    if (there) return there.id;
    const map = songTempoMap();
    const [numerator, denominator] = map.gridAt(map.barStartStep(bar)).timeSignature;
    tempoMapStore.set((prev) => putMeterEvent(prev, { bar, numerator, denominator }));
    return tempoMapStore.ref.current?.meter.find((e) => e.bar === bar)?.id ?? '';
}

export function changeMeterEvent(event: MeterEvent, patch: Partial<Omit<MeterEvent, 'id'>>): void {
    tempoMapStore.set((map) => putMeterEvent(map, { ...event, ...patch }));
}

/** Move a meter change by whole bars. It does not take the place of another one. */
export function moveMeterEvent(id: string, by: number): void {
    const events = tempoMapStore.ref.current?.meter ?? [];
    const event = events.find((e) => e.id === id);
    const bar = (event?.bar ?? 0) + by;
    if (event && bar >= 0 && !events.some((e) => e.bar === bar)) changeMeterEvent(event, { bar });
}
