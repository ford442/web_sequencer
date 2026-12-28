/**
 * The arrangement's ruler: bar numbers, the loop / punch braces (`RangeBar`) and
 * a marker on every bar line where the meter changes (#1828). Double-click a bar
 * to change the meter there; a selected marker is edited under the timeline.
 */
import React, { memo } from 'react';
import type { Arrangement, ArrangementRange } from '@/types/song';
import { removeMapEvent } from '@/arrangement/tempoMapEdit';
import { tempoMapStore } from '@/stores/tempoMapStore';
import { useValueStore } from '@/stores/valueStore';
import { RangeBar } from './RangeBar';
import { addMeterEvent, moveMeterEvent } from './tempoEvents';
import type { TimelineGrid } from './timelineGrid';

export interface TimelineRulerProps {
    grid: TimelineGrid;
    loopEnd: number;
    pxPerStep: number;
    headerWidth: number;
    /** Number every bar, or every fourth. */
    everyBar: boolean;
    range: ArrangementRange | undefined;
    selectedId: string | null;
    onSelect: (id: string | null) => void;
    onEdit: (updater: (prev: Arrangement) => Arrangement) => void;
}

export const TimelineRuler = memo(function TimelineRuler({
    grid, loopEnd, pxPerStep, headerWidth, everyBar, range, selectedId, onSelect, onEdit,
}: TimelineRulerProps) {
    const meter = useValueStore(tempoMapStore)?.meter ?? [];
    const laneWidth = grid.totalSteps * pxPerStep;

    const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
        const step = (e.clientX - e.currentTarget.getBoundingClientRect().left) / pxPerStep;
        const bar = grid.bars.find((b) => step < b.startStep + b.steps);
        if (bar && !(e.target as HTMLElement).closest('[data-range]')) onSelect(addMeterEvent(bar.bar));
    };
    const onMarkerKey = (e: React.KeyboardEvent, id: string) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') moveMeterEvent(id, e.key === 'ArrowRight' ? 1 : -1);
        else if (e.key === 'Delete' || e.key === 'Backspace') {
            tempoMapStore.set((map) => removeMapEvent(map, id));
            onSelect(null);
        } else return;
        e.preventDefault();
        e.stopPropagation();
    };

    return (
        <div className="sticky top-0 z-20 flex h-[22px] bg-[#0d1014] border-b border-gray-800" style={{ width: headerWidth + laneWidth }}>
            <div className="sticky left-0 z-10 shrink-0 bg-[#0d1014] border-r border-gray-800" style={{ width: headerWidth }} />
            {grid.bars.map(({ bar, startStep, steps }) => (
                <div
                    key={bar}
                    className={`shrink-0 border-l font-mono text-[10px] pl-1 leading-[22px] ${startStep < loopEnd ? 'border-gray-700 text-gray-500' : 'border-gray-800/50 text-gray-700'}`}
                    style={{ width: steps * pxPerStep }}
                >
                    {everyBar || bar % 4 === 0 ? bar + 1 : ''}
                </div>
            ))}
            <div className="absolute inset-y-0" style={{ left: headerWidth, width: laneWidth }} onDoubleClick={onDoubleClick}>
                <RangeBar range={range} pxPerStep={pxPerStep} snap={grid.snap} position={grid.position} onEdit={onEdit} />
                {meter.map((event) => {
                    const bar = grid.bars[event.bar];
                    // Past the end of the ruler: it is there again once the song is that long.
                    if (!bar) return null;
                    const selected = event.id === selectedId;
                    return (
                        <button
                            key={event.id}
                            type="button"
                            data-meter-event={event.id}
                            aria-pressed={selected}
                            aria-label={`Time signature ${event.numerator}/${event.denominator} from bar ${event.bar + 1}`}
                            title="Click to edit, arrows move it by a bar, Delete removes it"
                            onClick={() => onSelect(selected ? null : event.id)}
                            onDoubleClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => onMarkerKey(e, event.id)}
                            className="group absolute select-none top-0 h-[13px] flex items-start focus:outline-none"
                            style={{ left: bar.startStep * pxPerStep + 18 }}
                        >
                            {/* The button is the hit area, 44 px by touch; the mark keeps its size. */}
                            <span className={`px-1 rounded-br-[4px] font-mono text-[10px] font-bold leading-[13px] text-black group-focus-visible:ring-2 group-focus-visible:ring-white ${selected ? 'bg-amber-300' : 'bg-amber-500/80 group-hover:bg-amber-400'}`}>
                                {event.numerator}/{event.denominator}
                            </span>
                        </button>
                    );
                })}
            </div>
        </div>
    );
});
