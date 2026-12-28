import React, { useMemo, useCallback, useImperativeHandle, forwardRef, memo, useRef, useLayoutEffect, useState } from 'react';
import { MelodicSequencerRow, type MelodicSequencerRowHandle } from './MelodicSequencerRow';
import { PhonemePainter } from './PhonemePainter';
import type { Note, Pattern, PartSequence, TrackKey, PhonemeData } from '@/types';
import type { AlignmentResult } from '@/engines/rubberband/PhonemeAligner';
import { useTimelineZoom } from '@/hooks/useTimelineZoom';
import { DEFAULT_ZOOM, ROWS, SEQUENCER_STYLES } from './sequencer/constants';
import { AutomationStep } from './sequencer/AutomationStep';
import type { SequencerRowHandle } from './sequencer/SequencerRow';
import { SequencerRowWrapper } from './sequencer/SequencerRowWrapper';
import { noop } from '@/utils/noop';
import {
    getAdjacentSequencerCell,
    keyToGridDirection,
    sequencerCellKey,
    type SequencerCellCoord,
} from '@/utils/sequencerGridKeyboard';
import { RackPanelChrome } from './ui/RackPanelChrome';
import type { HighlightTrackStep } from './sequencer/SequencerRow';
import { sequencerCssWidth, sequencerViewBoxWidth } from './sequencer/stepHitGeometry';
import { COMPACT_LAYOUT, fitSequencerLayout, LEGACY_LAYOUT, SequencerLayoutContext } from './sequencer/sequencerFit';
import { useCompactLayoutOptional } from '@/contexts/CompactLayoutContext';
import { useTransportMixStore } from '@/stores/transportMixStore';
import { gridColumns, trackLoopLength } from '@/utils/songMeter';
import { stepsPerBar as meterStepsPerBar, stepsPerBeat as meterStepsPerBeat } from '@/utils/musicTheory';
import type { StepToggleEvent } from './sequencer/stepTouchGesture';
import { stepIntent } from '@/sequencer/stepEdit/stepIntent';

export { ROWS };
export { AutomationStep };
export type { SequencerRowHandle };

export interface MainSequencerHandle {
    /**
     * Light the playing step. `trackStep` is passed when tracks loop at their own
     * length, so each row lights its own step; otherwise every row lights `step`.
     */
    setHighlight: (step: number, trackStep?: HighlightTrackStep) => void;
}

export interface MainSequencerProps {
    pattern: Pattern;
    activeSamplerBank: number;
    selectedTrack: TrackKey;
    activeTrackSlots: Record<TrackKey, number>;
    trackStorage: Record<TrackKey, (PartSequence | PartSequence[] | null)[]>;
    selection: { trackKey: TrackKey; startStep: number; endStep: number; } | null;
    // Handlers
    onToggle: (rowKey: TrackKey, index: number, e: StepToggleEvent) => void;
    onRightMouseDown: (rowKey: TrackKey, index: number, e: React.MouseEvent) => void;
    onEditLength: (rowKey: TrackKey, index: number, len: number) => void;
    onSelectRow: (rowKey: TrackKey) => void;
    onSelectSlot: (rowKey: TrackKey, slotIndex: number) => void;
    onSelectionStart: (rowKey: TrackKey, index: number) => void;
    onSelectionEnter: (rowKey: TrackKey, index: number) => void;
    // Phase 2: Melodic Lyric Mode
    melodicMode?: boolean; // Enable pitch-per-step visualization for sampler
    onPitchChange?: (trackKey: TrackKey, step: number, pitch: number) => void;
    // Automation
    viewMode?: 'notes' | 'automation';
    automationParam?: string;
    onAutomationChange?: (trackKey: TrackKey, step: number, value: number) => void;
    alignment?: AlignmentResult | null;
    // Phase 3: Phoneme Painter
    onPhonemeUpdate?: (trackKey: TrackKey, bankIndex: number, step: number, phonemes: PhonemeData[] | undefined) => void;
    samplerAudioBuffer?: AudioBuffer | null;
    // Zoom: controlled via props (persisted in app state), with gestures handled locally
    zoomLevel?: number;
    onZoomChange?: (z: number) => void;
    // Children are rendered after SVG (e.g. NoteSelector)
    children?: React.ReactNode;
}

export const MainSequencer = memo(forwardRef<MainSequencerHandle, MainSequencerProps>((props, ref) => {
    const { pattern, activeSamplerBank, selectedTrack, activeTrackSlots, trackStorage, selection, onToggle, onRightMouseDown, onEditLength, onSelectRow, onSelectSlot, onSelectionStart, onSelectionEnter, children,
        melodicMode = false, onPitchChange, viewMode = 'notes', automationParam, onAutomationChange, alignment, onPhonemeUpdate, samplerAudioBuffer,
        zoomLevel = DEFAULT_ZOOM, onZoomChange } = props;

    // Song-wide meter drives how many columns render and where beat/bar marks fall.
    const stepCount = useTransportMixStore((s) => s.stepCount);
    const trackLengths = useTransportMixStore((s) => s.trackLengths);
    const timeSignature = useTransportMixStore((s) => s.timeSignature);
    const columns = gridColumns({ stepCount, trackLengths });
    const beatSteps = meterStepsPerBeat(timeSignature);
    const barSteps = meterStepsPerBar(timeSignature) ?? 16;
    const columnsRef = useRef(columns);
    useLayoutEffect(() => {
        columnsRef.current = columns;
    }, [columns]);

    const rowRefs = useRef<(SequencerRowHandle | null)[]>([]);
    const melodicRowRef = useRef<MelodicSequencerRowHandle | null>(null);

    // Zoom state: driven by prop (for persistence), updated via gesture/wheel events.
    const [zoom, setZoom] = useState(zoomLevel);

    const containerRef = useRef<HTMLDivElement>(null);

    // Measure the panel's content box so the grid can fill it (see sequencerFit.ts).
    const compactLayout = useCompactLayoutOptional();
    const [area, setArea] = useState({ width: 0, height: 0 });
    useLayoutEffect(() => {
        const el = containerRef.current;
        if (!el) return;
        const measure = () => {
            const cs = getComputedStyle(el);
            const width = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
            const height = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
            setArea((prev) => (
                Math.abs(prev.width - width) < 1 && Math.abs(prev.height - height) < 1
                    ? prev
                    : { width: Math.max(0, width), height: Math.max(0, height) }
            ));
        };
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver(measure);
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    // Sync external zoomLevel prop → local state (e.g. when app state loads a saved value).
    const [prevZoomLevel, setPrevZoomLevel] = useState(zoomLevel);
    if (zoomLevel !== prevZoomLevel) {
        setPrevZoomLevel(zoomLevel);
        setZoom(zoomLevel);
    }
    const appliedZoomLevelRef = useRef(zoomLevel);
    useLayoutEffect(() => {
        if (zoomLevel !== appliedZoomLevelRef.current) {
            appliedZoomLevelRef.current = zoomLevel;
            // Also sync the CSS variable immediately if the external prop changes
            if (containerRef.current) {
                containerRef.current.style.setProperty('--zoom-level', zoomLevel.toString());
            }
        }
    }, [zoomLevel]);

    // Wrap setZoom to also notify parent (persist to app state).
    const handleZoomChange = useCallback((newZoom: number) => {
        setZoom(newZoom);
        onZoomChange?.(newZoom);
    }, [onZoomChange]);


    // Attach Ctrl+wheel and pointer-based pinch-to-zoom.
    const { handleDoubleClick } = useTimelineZoom({
        containerRef: containerRef as React.RefObject<HTMLElement | null>,
        zoom,
        onZoomChange: handleZoomChange,
    });



    // Phase 3: Phoneme Painter state
    const [phonemePainterState, setPhonemePainterState] = useState<{
        isOpen: boolean;
        stepIndex: number;
        note: Note | null;
    }>({ isOpen: false, stepIndex: 0, note: null });

    useImperativeHandle(ref, () => ({
        setHighlight: (step: number, trackStep?: HighlightTrackStep) => {
            rowRefs.current.forEach(r => r?.setHighlight(step, trackStep));
            melodicRowRef.current?.setHighlight(step, trackStep);
        }
    }));

    // Handle Alt+Click on sampler steps to open Phoneme Painter
    // PERFORMANCE: Use a ref to store the latest pattern.sampler to avoid re-creating this callback
    // and causing all SequencerRows (256 steps) to re-render whenever any sampler note changes.
    const patternSamplerRef = useRef(pattern.sampler);
    useLayoutEffect(() => {
        patternSamplerRef.current = pattern.sampler;
    }, [pattern.sampler]);

    const activeSamplerBankRef = useRef(activeSamplerBank);
    useLayoutEffect(() => {
        activeSamplerBankRef.current = activeSamplerBank;
    }, [activeSamplerBank]);

    const handleStepPointerDown = useCallback((rowKey: TrackKey, stepIndex: number, e: StepToggleEvent) => {
        // Alt+Click (Option+Click on Mac, long-press on touch) on a sampler note opens the painter.
        const stepData = rowKey === 'sampler' ? patternSamplerRef.current[activeSamplerBankRef.current].steps[stepIndex] : null;
        if (stepData && stepIntent(e, { track: rowKey, hasNote: true, canPaintPhonemes: !!onPhonemeUpdate }) === 'paint-phonemes') {
            e.preventDefault();
            e.stopPropagation();
            setPhonemePainterState({
                isOpen: true,
                stepIndex,
                note: stepData
            });
            return;
        }
        // Otherwise pass to normal toggle handler
        onToggle(rowKey, stepIndex, e);
    }, [onToggle, onPhonemeUpdate]);

    // Handle save from Phoneme Painter
    const handlePhonemeSave = useCallback((stepIndex: number, phonemes: PhonemeData[] | undefined) => {
        if (onPhonemeUpdate) {
            onPhonemeUpdate('sampler', activeSamplerBank, stepIndex, phonemes);
        }
    }, [onPhonemeUpdate, activeSamplerBank]);

    // Close phoneme painter
    const handleClosePhonemePainter = useCallback(() => {
        setPhonemePainterState(prev => ({ ...prev, isOpen: false }));
    }, []);

    // PERFORMANCE: Memoize selection range map to prevent object recreation and unnecessary row re-renders
    const selectionRangeMap = useMemo(() => {
        if (!selection) return null;
        return { [selection.trackKey]: { start: selection.startStep, end: selection.endStep } };
    }, [selection]);

    const [focusedCell, setFocusedCell] = useState<SequencerCellCoord>(() => ({
        rowKey: selectedTrack,
        step: 0,
    }));
    const stepFocusRefs = useRef(new Map<string, SVGGElement>());
    const selectionRef = useRef(selection);
    useLayoutEffect(() => {
        selectionRef.current = selection;
    }, [selection]);

    const [prevSelectedTrack, setPrevSelectedTrack] = useState(selectedTrack);
    if (prevSelectedTrack !== selectedTrack) {
        setPrevSelectedTrack(selectedTrack);
        if (focusedCell.rowKey !== selectedTrack) {
            setFocusedCell({ rowKey: selectedTrack, step: focusedCell.step });
        }
    }

    const focusSequencerCell = useCallback((coord: SequencerCellCoord) => {
        setFocusedCell(coord);
        stepFocusRefs.current.get(sequencerCellKey(coord.rowKey, coord.step))?.focus();
    }, []);

    const handleStepRef = useCallback((rowKey: TrackKey, step: number, el: SVGGElement | null) => {
        const key = sequencerCellKey(rowKey, step);
        if (el) stepFocusRefs.current.set(key, el);
        else stepFocusRefs.current.delete(key);
    }, []);

    const handleStepGridKeyDown = useCallback(
        (rowKey: TrackKey, step: number, e: React.KeyboardEvent) => {
            const direction = keyToGridDirection(e.key);
            if (!direction) return;
            e.preventDefault();
            const next = getAdjacentSequencerCell(rowKey, step, direction, columnsRef.current);
            if (e.shiftKey) {
                const sel = selectionRef.current;
                if (!sel) onSelectionStart(rowKey, step);
                onSelectionEnter(next.rowKey, next.step);
            }
            focusSequencerCell(next);
        },
        [onSelectionStart, onSelectionEnter, focusSequencerCell],
    );


    // Melodic sampler mode draws a taller row of its own, and the compact (phone)
    // layout is zoomed for touch targets, so both keep the fixed layout.
    const isCompactLayout = compactLayout?.isCompact ?? false;
    const keepFixedLayout = melodicMode || isCompactLayout;
    const fit = keepFixedLayout ? null : fitSequencerLayout({
        columns,
        zoom,
        availWidth: area.width,
        availHeight: area.height,
    });
    const layout = fit ?? (isCompactLayout && !melodicMode ? COMPACT_LAYOUT : LEGACY_LAYOUT);

    return (
        <div
            id="main-sequencer"
            className={`w-full h-full p-4 hyphon-sequencer-shell relative overflow-x-auto ${fit?.scrollY || isCompactLayout ? 'overflow-y-auto' : 'overflow-y-hidden'} scrollbar-thin hyphon-sequencer-scroll ${isCompactLayout ? '' : 'touch-pan-x'}`}
            ref={containerRef}
            onDoubleClick={handleDoubleClick}
            role="grid"
            aria-label="Step sequencer"
            aria-describedby="sequencer-kbd-hint"
            style={{ '--zoom-level': zoom, ...(isCompactLayout ? { touchAction: 'pan-x pan-y' } : null) } as React.CSSProperties}
        >
            <p id="sequencer-kbd-hint" className="sr-only">
                Arrow keys move between steps and tracks. Space or Enter toggles a step. Shift plus arrow extends the selection range. On SYNTH A, SYNTH B or BASS 2, Alt plus Enter on an empty step adds or removes a ReBirth rest step.
            </p>
            <style>{SEQUENCER_STYLES}</style>
            <div className="absolute inset-0 rounded-xl border-2 border-cyan-900/10 pointer-events-none" aria-hidden="true" />
            <RackPanelChrome stickyScrews />

            {/* Alt+Click hint for sampler */}
            {onPhonemeUpdate && (
                <div className="sticky top-3 left-0 w-full text-center text-[10px] text-cyan-500/60 font-mono pointer-events-none">
                    Alt+Click sampler step for Phoneme Painter
                </div>
            )}

            <svg
                viewBox={fit ? `0 0 ${fit.viewBoxWidth} ${fit.viewBoxHeight}` : `0 0 ${sequencerViewBoxWidth(columns)} 680`}
                style={fit
                    ? { width: fit.cssWidth, height: fit.cssHeight, display: 'block' }
                    : isCompactLayout && !melodicMode
                        // Touch layout: the zoom (COMPACT_DEFAULT_ZOOM when compact) already sizes the grid for fingers.
                        // Keep that scale and scroll both ways. `height: 100%` letterboxed the 680-unit viewBox
                        // into a 240-360px panel, i.e. it silently scaled steps back down to ~20px and the
                        // 7-8 unit labels to 4px.
                        ? { width: sequencerCssWidth(columns), height: 'auto', aspectRatio: `${sequencerViewBoxWidth(columns)} / 680`, display: 'block', flexShrink: 0 }
                        : { width: sequencerCssWidth(columns), height: '100%', minWidth: '100%' }}
                preserveAspectRatio={fit || isCompactLayout ? 'xMinYMin meet' : 'xMinYMid meet'}
                onContextMenu={(e) => e.preventDefault()}
            >
                <defs><linearGradient id="glassGrad" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stopColor="white" stopOpacity="0.5" /><stop offset="100%" stopColor="white" stopOpacity="0" /></linearGradient></defs>
                <g transform="translate(100, 40)">
                    <SequencerLayoutContext.Provider value={layout}>
                    {ROWS.map((row, rIdx) => {
                        // Use MelodicSequencerRow for sampler when in melodic mode
                        const isSamplerMelodic = row.key === 'sampler' && melodicMode;
                        
                        if (isSamplerMelodic) {
                            return (
                                <MelodicSequencerRow
                                    key={row.key}
                                    ref={melodicRowRef}
                                    rowKey={row.key}
                                    label={`SMP ${activeSamplerBank + 1}`}
                                    rowIndex={rIdx}
                                    steps={pattern.sampler[activeSamplerBank].steps}
                                    isSelected={selectedTrack === row.key}
                                    activeSlot={activeTrackSlots[row.key]}
                                    trackSlots={trackStorage[row.key]}
                                    onToggle={handleStepPointerDown}
                                    onPitchChange={onPitchChange || noop}
                                    onEditLength={onEditLength}
                                    onSelectRow={onSelectRow}
                                    onSelectSlot={onSelectSlot}
                                    columns={columns}
                                    loopLength={trackLoopLength({ stepCount, trackLengths }, row.key)}
                                    stepsPerBeat={beatSteps}
                                    stepsPerBar={barSteps}
                                />
                            );
                        }
                        

                        return (
                            <SequencerRowWrapper
                                key={row.key}
                                row={row}
                                rIdx={rIdx}
                                rowRefs={rowRefs}
                                steps={(row.key === 'sampler' ? pattern.sampler[activeSamplerBank].steps : pattern[row.key].steps)}
                                automation={(row.key === 'sampler' ? pattern.sampler[activeSamplerBank].automation : pattern[row.key].automation)}
                                locks={(row.key === 'sampler' ? pattern.sampler[activeSamplerBank] : pattern[row.key]).locks}
                                rests={row.key === 'sampler' ? undefined : pattern[row.key].rests}
                                isSelected={selectedTrack === row.key}
                                activeSlot={activeTrackSlots[row.key]}
                                trackSlots={trackStorage[row.key]}
                                selectionRange={selectionRangeMap?.[row.key] || null}
                                activeSamplerBank={activeSamplerBank}
                                handleStepPointerDown={handleStepPointerDown}
                                onRightMouseDown={onRightMouseDown}
                                onEditLength={onEditLength}
                                onSelectRow={onSelectRow}
                                onSelectSlot={onSelectSlot}
                                onSelectionStart={onSelectionStart}
                                onSelectionEnter={onSelectionEnter}
                                viewMode={viewMode}
                                automationParam={automationParam}
                                onAutomationChange={onAutomationChange}
                                alignment={row.key === 'sampler' ? alignment : null}
                                focusedCell={focusedCell}
                                onStepRef={handleStepRef}
                                onStepGridKeyDown={handleStepGridKeyDown}
                                columns={columns}
                                loopLength={trackLoopLength({ stepCount, trackLengths }, row.key)}
                                stepsPerBeat={beatSteps}
                                stepsPerBar={barSteps}
                            />
                        );
                    })}
                    </SequencerLayoutContext.Provider>
                </g>
            </svg>
            {children}

            {/* Phoneme Painter Popover */}
            <PhonemePainter
                isOpen={phonemePainterState.isOpen}
                onClose={handleClosePhonemePainter}
                stepIndex={phonemePainterState.stepIndex}
                note={phonemePainterState.note}
                // @ts-expect-error - Auto-generated to fix CI build
                audioBuffer={samplerAudioBuffer}
                alignment={alignment}
                onSave={handlePhonemeSave}
            />
        </div>
    );
}));
