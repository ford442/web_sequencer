/**
 * The tempo lane (#1828): the song's tempo as an automation lane at the top of
 * the arrangement. Double-click adds a point, dragging moves it, a right-click
 * or Delete removes it; a point holds its tempo or ramps to the next one. The
 * selected point is edited under the timeline (`TempoEventInspector`). A drag
 * previews here and commits once, on release: one undo step.
 */
import React, { memo, useMemo, useState } from 'react';
import type { SongTempoMap, TempoEvent } from '@/types/song';
import { arrangementPlayhead } from '@/arrangement/playhead';
import { clampBpm, MAX_BPM, MIN_BPM, STEPS_PER_BEAT } from '@/arrangement/tempoMap';
import { putTempoEvent, removeMapEvent } from '@/arrangement/tempoMapEdit';
import { tempoMapStore, useSongTempoMap } from '@/stores/tempoMapStore';
import { useValueStore } from '@/stores/valueStore';
import { addMeterEvent, addTempoEvent, changeTempoEvent } from './tempoEvents';
import type { TimelineGrid } from './timelineGrid';

export const TEMPO_LANE_HEIGHT = 46;
const PAD = 9;
const POINT = 12;

export interface TempoLaneProps {
    grid: TimelineGrid;
    pxPerStep: number;
    headerWidth: number;
    loopEnd: number;
    selectedId: string | null;
    onSelect: (id: string | null) => void;
}

interface Scale {
    lo: number;
    hi: number;
}

interface Drag {
    pointerId: number;
    originX: number;
    originY: number;
    event: TempoEvent;
    preview: TempoEvent;
    /** Held still under the pointer. */
    scale: Scale;
}

/** The BPM the lane spans: all there is, and room to pull a point further. */
function scaleOf(base: number, events: readonly TempoEvent[]): Scale {
    const all = [base, ...events.map((e) => e.bpm)];
    const lo = Math.min(...all);
    const hi = Math.max(...all);
    const room = Math.max(10, (40 - (hi - lo)) / 2);
    return { lo: Math.max(MIN_BPM, lo - room), hi: Math.min(MAX_BPM, hi + room) };
}

const PLOT = TEMPO_LANE_HEIGHT - 1 - 2 * PAD;
const yOf = (bpm: number, { lo, hi }: Scale): number => PAD + ((hi - bpm) / (hi - lo)) * PLOT;
const bpmPerPx = ({ lo, hi }: Scale): number => (hi - lo) / PLOT;

/** Straight between two points of a ramp, flat with a jump otherwise: the map's own shape. */
function curvePath(base: number, map: SongTempoMap | null, scale: Scale, width: number, pxPerBeat: number): string {
    const events = map?.tempo ?? [];
    let d = `M0 ${yOf(base, scale)}`;
    events.forEach((event, i) => {
        const x = event.beat * pxPerBeat;
        const y = yOf(event.bpm, scale);
        d += events[i - 1]?.curve === 'ramp' ? `L${x} ${y}` : `H${x}V${y}`;
    });
    return `${d}H${width}`;
}

export const TempoLane = memo(function TempoLane({ grid, pxPerStep, headerWidth, loopEnd, selectedId, onSelect }: TempoLaneProps) {
    const map = useValueStore(tempoMapStore);
    const time = useSongTempoMap();
    const [drag, setDrag] = useState<Drag | null>(null);
    const shown = useMemo(() => (drag ? putTempoEvent(map, drag.preview) : map), [drag, map]);
    const events = shown?.tempo ?? [];
    const scale = drag?.scale ?? scaleOf(time.baseBpm, map?.tempo ?? []);
    const pxPerBeat = pxPerStep * STEPS_PER_BEAT;
    const laneWidth = grid.totalSteps * pxPerStep;

    const onLaneDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
        const rect = e.currentTarget.getBoundingClientRect();
        const step = Math.max(0, Math.round((e.clientX - rect.left) / pxPerStep / grid.snap) * grid.snap);
        onSelect(addTempoEvent(step, Math.round(scale.hi - (e.clientY - rect.top - PAD) * bpmPerPx(scale))));
    };
    const remove = (id: string) => {
        tempoMapStore.set((prev) => removeMapEvent(prev, id));
        onSelect(null);
    };

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>, event: TempoEvent) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        onSelect(event.id);
        setDrag({ pointerId: e.pointerId, originX: e.clientX, originY: e.clientY, event, preview: event, scale });
    };
    const onPointerMove = (e: React.PointerEvent) => {
        if (!drag || e.pointerId !== drag.pointerId) return;
        const { event } = drag;
        const snap = (e.shiftKey ? 1 : grid.snap) / STEPS_PER_BEAT;
        const dx = (e.clientX - drag.originX) / pxPerBeat;
        const dy = (drag.originY - e.clientY) * bpmPerPx(drag.scale);
        // A small move along one axis leaves the other alone.
        const beat = Math.abs(dx) < snap / 2 ? event.beat : Math.max(0, Math.round((event.beat + dx) / snap) * snap);
        const bpm = clampBpm(e.shiftKey ? Math.round((event.bpm + dy) * 10) / 10 : Math.round(event.bpm + dy));
        setDrag({ ...drag, preview: { ...event, beat, bpm: Math.abs(e.clientY - drag.originY) < 2 ? event.bpm : bpm } });
    };
    const onPointerUp = (e: React.PointerEvent) => {
        if (!drag || e.pointerId !== drag.pointerId) return;
        setDrag(null);
        changeTempoEvent(drag.event, drag.preview);
    };
    const onPointKey = (e: React.KeyboardEvent, event: TempoEvent) => {
        const fine = e.altKey;
        const move = (dir: number) => changeTempoEvent(event, { beat: Math.max(0, event.beat + (dir * (fine ? 1 : grid.snap)) / STEPS_PER_BEAT) });
        if (e.key === 'ArrowUp') changeTempoEvent(event, { bpm: event.bpm + (fine ? 0.1 : 1) });
        else if (e.key === 'ArrowDown') changeTempoEvent(event, { bpm: event.bpm - (fine ? 0.1 : 1) });
        else if (e.key === 'ArrowLeft') move(-1);
        else if (e.key === 'ArrowRight') move(1);
        else if (e.key === 'r' || e.key === 'R') changeTempoEvent(event, { curve: event.curve === 'ramp' ? 'step' : 'ramp' });
        else if (e.key === 'Delete' || e.key === 'Backspace') remove(event.id);
        else return;
        e.preventDefault();
        // Not a note for the computer keyboard, too.
        e.stopPropagation();
    };

    const here = () => Math.floor(Math.max(0, arrangementPlayhead.get()) / grid.snap) * grid.snap;
    const small = 'shrink-0 h-5 px-[3px] text-[10px] font-mono tracking-tighter leading-none rounded border border-zinc-700 text-gray-400 hover:text-white hover:bg-zinc-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500';
    return (
        <div className="flex border-b border-gray-900" style={{ height: TEMPO_LANE_HEIGHT }} data-testid="tempo-lane">
            <div className="sticky left-0 z-10 shrink-0 flex flex-col justify-center gap-0.5 pl-2 [@media(pointer:coarse)]:pl-px bg-[#0b0d10] border-r border-gray-800" style={{ width: headerWidth }}>
                {/* By touch every button is 44 px (accessibility.css): the two of them fill the header. */}
                <span className="[@media(pointer:coarse)]:hidden font-mono text-[10px] font-bold tracking-[0.12em] text-amber-400">TEMPO</span>
                <div className="flex gap-1 [@media(pointer:coarse)]:gap-0">
                    <button
                        type="button" className={small} aria-label="Add a tempo point at the playhead" title="Add a tempo point at the playhead"
                        onClick={() => onSelect(addTempoEvent(here(), time.bpmAt(here() / STEPS_PER_BEAT)))}
                    >
                        + BPM
                    </button>
                    <button
                        type="button" className={small} aria-label="Add a time signature change at the playhead" title="Change the time signature from the playhead's bar on"
                        onClick={() => onSelect(addMeterEvent(time.gridAt(here()).bar))}
                    >
                        + MTR
                    </button>
                </div>
            </div>
            <div
                className="relative overflow-hidden select-none"
                style={{ width: laneWidth }}
                title="Double-click to add a tempo point"
                onPointerDown={() => onSelect(null)}
                onDoubleClick={onLaneDoubleClick}
            >
                <svg width={laneWidth} height={TEMPO_LANE_HEIGHT - 1} className="absolute inset-0 pointer-events-none" aria-hidden="true">
                    {grid.bars.map((b) => <path key={b.bar} d={`M${b.startStep * pxPerStep + 0.5} 0V${TEMPO_LANE_HEIGHT}`} stroke="rgba(255,255,255,0.05)" />)}
                    <path d={curvePath(time.baseBpm, shown, scale, laneWidth, pxPerBeat)} fill="none" stroke="#fbbf24" strokeWidth={1.5} opacity={events.length > 0 ? 0.9 : 0.35} />
                </svg>
                <div className="absolute inset-y-0 right-0 bg-black/40 pointer-events-none" style={{ left: loopEnd * pxPerStep }} />
                {events.length === 0 && (
                    <span className="absolute left-1.5 bottom-0.5 font-mono text-[10px] text-gray-500 pointer-events-none">{time.baseBpm} BPM throughout</span>
                )}
                {events.map((event) => {
                    const selected = event.id === selectedId;
                    const x = event.beat * pxPerBeat;
                    const y = yOf(event.bpm, scale);
                    const at = grid.position(Math.round(event.beat * STEPS_PER_BEAT * 1000) / 1000);
                    return (
                        <React.Fragment key={event.id}>
                            <div
                                role="slider"
                                tabIndex={0}
                                data-tempo-event={event.id}
                                aria-label={`Tempo at ${at}`}
                                aria-orientation="vertical"
                                aria-valuemin={MIN_BPM}
                                aria-valuemax={MAX_BPM}
                                aria-valuenow={event.bpm}
                                aria-valuetext={`${event.bpm} BPM${event.curve === 'ramp' ? ', ramps to the next point' : ''}`}
                                title="Drag to move, Shift for fine. R: ramp, Delete or right-click: remove"
                                className="group absolute flex items-center justify-center -translate-x-1/2 -translate-y-1/2 cursor-grab active:cursor-grabbing touch-none focus:outline-none"
                                style={{ left: Math.max(POINT / 2, x), top: y, width: POINT, height: POINT }}
                                onPointerDown={(e) => onPointerDown(e, event)}
                                onPointerMove={onPointerMove}
                                onPointerUp={onPointerUp}
                                onPointerCancel={() => setDrag(null)}
                                onDoubleClick={(e) => e.stopPropagation()}
                                onContextMenu={(e) => { e.preventDefault(); remove(event.id); }}
                                onKeyDown={(e) => onPointKey(e, event)}
                            >
                                {/* The slider is the hit area, 44 px by touch; this is the mark in its middle. */}
                                <span
                                    className={`shrink-0 box-border border-2 group-focus-visible:ring-2 group-focus-visible:ring-white ${event.curve === 'ramp' ? 'rotate-45 rounded-[2px]' : 'rounded-full'} ${selected ? 'bg-white border-amber-400' : 'bg-amber-400 border-[#0a0d10] group-hover:bg-amber-300'}`}
                                    style={{ width: POINT, height: POINT }}
                                />
                            </div>
                            <span
                                className="absolute font-mono text-[10px] text-amber-200/90 pointer-events-none"
                                style={{ left: x + POINT / 2 + 3, top: y < TEMPO_LANE_HEIGHT / 2 ? y + 1 : y - 15 }}
                            >
                                {event.bpm}
                            </span>
                        </React.Fragment>
                    );
                })}
            </div>
        </div>
    );
});
