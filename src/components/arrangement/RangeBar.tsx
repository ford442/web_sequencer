/**
 * The loop / punch braces (#1812): a bar on the arrangement's ruler, and the
 * switch that says what they do. Drag along the ruler to set them, drag an end
 * to move it, drag the bar to move both. Each end is a slider for the keyboard.
 * A drag previews here and commits once, on release: one undo step.
 */
import React, { memo, useState } from 'react';
import type { Arrangement, ArrangementRange, ArrangementRangeMode } from '@/types/song';
import { dragRange, setArrangementRange, type RangeDragMode } from '@/arrangement/range';

type Edit = (updater: (prev: Arrangement) => Arrangement) => void;

export interface RangeBarProps {
    range: ArrangementRange | undefined;
    pxPerStep: number;
    /** Grid unit in steps; Shift while dragging = one step. */
    snap: number;
    /** Song step as "bar.beat.sixteenth". */
    position: (step: number) => string;
    onEdit: Edit;
}

interface Drag {
    mode: RangeDragMode;
    pointerId: number;
    originX: number;
    /** Song step the pointer went down on, unsnapped. */
    downStep: number;
    from: ArrangementRange;
    preview: ArrangementRange | null;
}

const COLOR: Record<ArrangementRangeMode, string> = { off: '#71717a', loop: '#22d3ee', punch: '#f87171' };

export const RangeBar = memo(function RangeBar({ range, pxPerStep, snap, position, onEdit }: RangeBarProps) {
    const [drag, setDrag] = useState<Drag | null>(null);
    const shown = drag?.preview ?? range ?? null;
    const commit = (next: ArrangementRange) => onEdit((prev) => setArrangementRange(prev, next));

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        const part = (e.target as HTMLElement).closest('[data-range]')?.getAttribute('data-range') as RangeDragMode | null | undefined;
        const downStep = (e.clientX - e.currentTarget.getBoundingClientRect().left) / pxPerStep;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        setDrag({
            mode: part && range ? part : 'new', pointerId: e.pointerId, originX: e.clientX, downStep,
            from: range ?? { startStep: 0, endStep: 1, mode: 'loop' }, preview: null,
        });
    };
    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!drag || e.pointerId !== drag.pointerId) return;
        const dx = (e.clientX - drag.originX) / pxPerStep;
        // A click on the ruler sets nothing.
        if (!drag.preview && Math.abs(e.clientX - drag.originX) < 4) return;
        setDrag({ ...drag, preview: dragRange(drag.mode, drag.from, drag.downStep, dx, e.shiftKey ? 1 : snap) });
    };
    const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!drag || e.pointerId !== drag.pointerId) return;
        setDrag(null);
        if (drag.preview) commit(drag.preview);
    };
    const onHandleKey = (e: React.KeyboardEvent, edge: 'start' | 'end') => {
        if (!range || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
        e.preventDefault();
        const unit = e.altKey ? 1 : snap;
        commit(dragRange(edge, range, 0, e.key === 'ArrowRight' ? unit : -unit, unit));
    };

    const color = COLOR[shown?.mode ?? 'off'];
    return (
        <div
            data-testid="arrangement-range"
            className="absolute inset-0 touch-none cursor-crosshair"
            title="Drag to set the loop / punch range, double-click to change the time signature"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={() => setDrag(null)}
        >
            {shown && (
                <div
                    data-range="move"
                    className="absolute bottom-0 h-[9px] cursor-grab"
                    style={{
                        left: shown.startStep * pxPerStep,
                        width: (shown.endStep - shown.startStep) * pxPerStep,
                        background: `${color}55`,
                        borderTop: `2px solid ${color}`,
                    }}
                >
                    {(['start', 'end'] as const).map((edge) => {
                        const step = edge === 'start' ? shown.startStep : shown.endStep;
                        return (
                            <div
                                key={edge}
                                data-range={edge}
                                role="slider"
                                tabIndex={0}
                                aria-label={edge === 'start' ? 'Range start' : 'Range end'}
                                aria-valuemin={edge === 'start' ? 0 : shown.startStep + 1}
                                aria-valuemax={edge === 'start' ? shown.endStep - 1 : undefined}
                                aria-valuenow={step}
                                aria-valuetext={position(step)}
                                onKeyDown={(e) => onHandleKey(e, edge)}
                                className={`absolute -top-[2px] bottom-0 w-[7px] cursor-ew-resize focus:outline-none focus-visible:ring-2 focus-visible:ring-white ${edge === 'start' ? 'left-0' : 'right-0'}`}
                                style={{ background: color }}
                            />
                        );
                    })}
                </div>
            )}
        </div>
    );
});

const MODES: readonly { mode: ArrangementRangeMode; label: string; title: string }[] = [
    { mode: 'off', label: 'OFF', title: 'Play the whole song' },
    { mode: 'loop', label: 'LOOP', title: 'Repeat the range. Recording makes a take of every round' },
    { mode: 'punch', label: 'PUNCH', title: 'An audio recording begins and ends with the range' },
];

export const RangeModeButtons = memo(function RangeModeButtons({ range, fallback, onEdit, buttonClass, idleClass }: {
    range: ArrangementRange | undefined;
    /** The range to switch on when there is none yet. */
    fallback: Pick<ArrangementRange, 'startStep' | 'endStep'>;
    onEdit: Edit;
    buttonClass: string;
    idleClass: string;
}) {
    const current = range?.mode ?? 'off';
    return (
        <div role="group" aria-label="Loop and punch range" className="flex gap-1">
            {MODES.map(({ mode, label, title }) => (
                <button
                    key={mode}
                    type="button"
                    title={title}
                    aria-pressed={current === mode}
                    onClick={() => onEdit((prev) => {
                        const now = prev.range ?? (mode === 'off' ? null : { startStep: fallback.startStep, endStep: fallback.endStep });
                        return now ? setArrangementRange(prev, { startStep: now.startStep, endStep: now.endStep, mode }) : prev;
                    })}
                    className={`${buttonClass} ${current !== mode ? idleClass : mode === 'punch' ? 'bg-red-900/50 text-red-300 border-red-600' : 'bg-cyan-900/50 text-cyan-300 border-cyan-600'}`}
                >
                    {label}
                </button>
            ))}
        </div>
    );
});
