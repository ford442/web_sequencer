/**
 * The take lanes under an audio track (#1812 P4): lane n holds take n of every
 * clip on the track. Swipe over a take to have the clip play it there; what the
 * comp plays is lit. A swipe previews here and commits once, on release, so it
 * is one undo step. Nothing is cut: a take always keeps its whole recording.
 */
import React, { memo, useState } from 'react';
import type { Arrangement, ArrangementRange, AudioClip, AudioTake, AudioTrack } from '@/types/song';
import { compSpans, compTake, editTakes, removeTake } from '@/arrangement/takes';
import { swipeRange, takeLaneCount, takeRowKey } from './takeRows';

const LIT = '#2dd4bf';

export interface TakeLanesProps {
    track: AudioTrack;
    clips: readonly AudioClip[];
    rowHeight: number;
    headerWidth: number;
    laneWidth: number;
    pxPerStep: number;
    /** Grid unit in steps; Shift while swiping = one step. */
    snap: number;
    /** Shift + Enter gives a take this part of its clip. */
    range: ArrangementRange | undefined;
    onEdit: (updater: (prev: Arrangement) => Arrangement) => void;
}

interface Swipe {
    clip: string;
    take: string;
    pointerId: number;
    from: number;
    span: [number, number] | null;
}

export const TakeLanes = memo(function TakeLanes({
    track, clips, rowHeight, headerWidth, laneWidth, pxPerStep, snap, range, onEdit,
}: TakeLanesProps) {
    const [swipe, setSwipe] = useState<Swipe | null>(null);
    const comp = (clip: AudioClip, take: string, from: number, to: number) =>
        onEdit((prev) => editTakes(prev, clip.id, (c) => compTake(c, take, from, to)));
    const remove = (clip: AudioClip, take: string) => onEdit((prev) => editTakes(prev, clip.id, (c) => removeTake(c, take)));

    const stepAt = (e: React.PointerEvent<HTMLElement>, clip: AudioClip) =>
        clip.startStep + (e.clientX - e.currentTarget.getBoundingClientRect().left) / pxPerStep;

    const onKeyDown = (e: React.KeyboardEvent, clip: AudioClip, take: AudioTake) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            const inRange = e.shiftKey && range ? range : { startStep: clip.startStep, endStep: clip.startStep + clip.lengthSteps };
            comp(clip, take.id, inRange.startStep, inRange.endStep);
        } else if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault();
            remove(clip, take.id);
        }
    };

    return Array.from({ length: takeLaneCount(clips) }, (_, lane) => (
        <div key={lane} className="flex border-b border-gray-900/60 bg-black/30" style={{ height: rowHeight }}>
            <div className="sticky left-0 z-10 shrink-0 flex items-center pl-4 bg-[#0b0d10] border-r border-gray-800 font-mono text-[9px] text-gray-500" style={{ width: headerWidth }}>
                TAKE {lane + 1}
            </div>
            <div className="relative" data-take-lane={takeRowKey(track.id, lane)} style={{ width: laneWidth }}>
                {clips.map((clip) => {
                    const take = clip.takes?.[lane];
                    if (!take) return null;
                    const played = compSpans(clip).filter((s) => s.take === take.id);
                    const active = swipe && swipe.clip === clip.id && swipe.take === take.id ? swipe : null;
                    const whole = played.length === 1 && played[0].to - played[0].from === clip.lengthSteps;
                    return (
                        <div key={clip.id} className="group absolute top-[3px] bottom-[3px]"
                            style={{ left: clip.startStep * pxPerStep, width: Math.max(4, clip.lengthSteps * pxPerStep) }}>
                        <div
                            role="button"
                            tabIndex={0}
                            data-take-id={take.id}
                            aria-pressed={whole ? true : played.length ? 'mixed' : false}
                            aria-label={`${track.name}, ${take.name}. Swipe to use a part of it, Enter to use all of it, Delete to delete it`}
                            title="Swipe to use this take there · Enter: all of it · Shift+Enter: the loop range · Del: delete"
                            className="absolute inset-0 overflow-hidden rounded-[3px] border border-dashed border-teal-800 select-none touch-none cursor-text focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
                            onKeyDown={(e) => onKeyDown(e, clip, take)}
                            onDoubleClick={() => comp(clip, take.id, clip.startStep, clip.startStep + clip.lengthSteps)}
                            onPointerDown={(e) => {
                                if (e.button !== 0) return;
                                e.stopPropagation();
                                e.currentTarget.setPointerCapture?.(e.pointerId);
                                setSwipe({ clip: clip.id, take: take.id, pointerId: e.pointerId, from: stepAt(e, clip), span: null });
                            }}
                            onPointerMove={(e) => {
                                if (!active || e.pointerId !== active.pointerId) return;
                                const at = stepAt(e, clip);
                                // A click is not a swipe.
                                if (!active.span && Math.abs(at - active.from) * pxPerStep < 4) return;
                                setSwipe({ ...active, span: swipeRange(clip, active.from, at, e.shiftKey ? 1 : snap) });
                            }}
                            onPointerUp={(e) => {
                                if (!active || e.pointerId !== active.pointerId) return;
                                setSwipe(null);
                                if (active.span) comp(clip, take.id, ...active.span);
                            }}
                            onPointerCancel={() => setSwipe(null)}
                        >
                            {played.map((s) => (
                                <span key={s.from} data-comp-span={`${s.from}-${s.to}`} className="absolute inset-y-0 pointer-events-none border-x border-teal-300/70"
                                    style={{ left: (s.from - clip.startStep) * pxPerStep, width: (s.to - s.from) * pxPerStep, background: `${LIT}2e` }} />
                            ))}
                            {active?.span && (
                                <span className="absolute inset-y-0 bg-white/25 pointer-events-none"
                                    style={{ left: (active.span[0] - clip.startStep) * pxPerStep, width: (active.span[1] - active.span[0]) * pxPerStep }} />
                            )}
                            <span className="absolute left-1 top-0.5 rounded-sm bg-black/45 px-1 font-mono text-[9px] leading-[12px] text-white/80 pointer-events-none">{take.name}</span>
                        </div>
                        <button
                            type="button"
                            aria-label={`Delete ${take.name}`}
                            onClick={() => remove(clip, take.id)}
                            className="absolute right-1 top-0.5 h-3.5 w-3.5 rounded-sm bg-black/60 text-[9px] leading-none text-red-300 opacity-0 group-hover:opacity-100 focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
                        >
                            <span aria-hidden="true">✕</span>
                        </button>
                        </div>
                    );
                })}
            </div>
        </div>
    ));
});
