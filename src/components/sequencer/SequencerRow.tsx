import { memo, forwardRef, useContext, useRef, useCallback, useImperativeHandle, useLayoutEffect, useMemo } from 'react';
import { noteToMidi } from '@/utils/musicTheory';
import type { Note, PartSequence, RestStep, TrackKey } from '@/types';
import type { AlignmentResult } from '@/engines/rubberband/PhonemeAligner';
import type { SequencerCellCoord } from '@/utils/sequencerGridKeyboard';
import { AutomationStep } from './AutomationStep';
import { SvgStep } from './SvgStep';
import { TrackSlotStrip } from './TrackSlotButton';
import { GridIndicators } from '@/components/GridIndicators';
import { TrackMuteSoloButtons } from './TrackMuteSoloButtons';
import { TrackLoopLengthChip } from './TrackLoopLengthChip';
import { PianoRollChip } from './PianoRollChip';
import { NUM_STEPS } from '@/constants';
import { lockMarks } from '@/sequencer/paramLocks/locks';
import { setStepPlayhead } from './playhead';
import { SequencerLayoutContext } from './sequencerFit';
import type { StepToggleEvent } from './stepTouchGesture';

/**
 * `trackStep` maps a row to the step it is playing when tracks loop at their own
 * length; without it every row lights the master `step`.
 */
export type HighlightTrackStep = (key: TrackKey) => number;
export interface SequencerRowHandle { setHighlight: (step: number, trackStep?: HighlightTrackStep) => void; }

interface SequencerRowProps {
    rowKey: TrackKey, label: string, rowIndex: number, steps: (Note | null)[], isSelected: boolean, activeSlot: number,
    trackSlots: (PartSequence | PartSequence[] | null)[], onToggle: (k: TrackKey, i: number, e: StepToggleEvent) => void,
    onRightMouseDown: (k: TrackKey, i: number, e: React.MouseEvent) => void, onEditLength: (k: TrackKey, i: number, len: number) => void,
    onSelectRow: (k: TrackKey) => void, onSelectSlot: (k: TrackKey, slot: number) => void,
    onSelectionStart?: (k: TrackKey, i: number) => void,
    onSelectionEnter?: (k: TrackKey, i: number) => void,
    selectionRange?: { start: number, end: number } | null,
    // Automation Props
    automation?: { [param: string]: (number | null)[] },
    /** ReBirth rest steps (`PartSequence.rests`): drawn on the empty steps that have one. */
    rests?: (RestStep | null)[],
    /** Parameter locks (`PartSequence.locks`): the steps that hold one are marked. */
    locks?: PartSequence['locks'],
    viewMode?: 'notes' | 'automation',
    automationParam?: string,
    onAutomationChange?: (k: TrackKey, i: number, val: number) => void,
    alignment?: AlignmentResult | null,
    focusedCell?: SequencerCellCoord | null,
    onStepRef?: (rowKey: TrackKey, step: number, el: SVGGElement | null) => void,
    onStepGridKeyDown?: (rowKey: TrackKey, step: number, e: React.KeyboardEvent) => void,
    /** Columns to draw: the longest of the pattern and every track loop. */
    columns?: number,
    /** This track's own loop length; steps at or past it render as out of loop. */
    loopLength?: number,
    stepsPerBeat?: number,
    stepsPerBar?: number,
}

export const SequencerRow = memo(forwardRef<SequencerRowHandle, SequencerRowProps>((props, ref) => {
    const { rowKey, label, rowIndex, steps, isSelected, activeSlot, trackSlots, onToggle, onRightMouseDown, onEditLength, onSelectRow, onSelectSlot, onSelectionStart, onSelectionEnter, selectionRange,
        automation, rests, locks, viewMode, automationParam, onAutomationChange, alignment,
        focusedCell, onStepRef, onStepGridKeyDown,
        columns = NUM_STEPS, loopLength = columns, stepsPerBeat = 4, stepsPerBar = 16 } = props;
    const { rowPitch, stepScaleY, labelScale, timelineScaleX } = useContext(SequencerLayoutContext);
    const stepRefs = useRef<(SVGGElement | null)[]>([]);
    const lastStepRef = useRef(-1);
    const lastActiveIndexRef = useRef(-1);
    const stepsRef = useRef(steps);
    const viewModeRef = useRef(viewMode);
    const rafRef = useRef<number | null>(null);

    useLayoutEffect(() => {
        stepsRef.current = steps;
        viewModeRef.current = viewMode;
    }, [steps, viewMode]);

    const updateClasses = useCallback((step: number) => {
        if (rafRef.current) {
            cancelAnimationFrame(rafRef.current);
        }

        rafRef.current = requestAnimationFrame(() => {
            let newActiveIndex = -1;
            // Logic differs for automation (always step 1) vs notes (can be longer)
            if (viewModeRef.current === 'automation') {
                 newActiveIndex = step;
            } else {
                for (let i = step; i >= 0; i--) {
                    if (stepRefs.current[i]) {
                        const length = stepsRef.current[i]?.length || 1;
                        if (i + length > step) { newActiveIndex = i; }
                        break;
                    }
                }
            }

            if (newActiveIndex !== lastActiveIndexRef.current) {
                if (lastActiveIndexRef.current !== -1) { setStepPlayhead(stepRefs.current[lastActiveIndexRef.current], false); }
                if (newActiveIndex !== -1) { setStepPlayhead(stepRefs.current[newActiveIndex], true); }
                lastActiveIndexRef.current = newActiveIndex;
            }
        });
    }, []);

    useLayoutEffect(() => {
        return () => {
            if (rafRef.current) {
                cancelAnimationFrame(rafRef.current);
            }
        };
    }, []);

    useImperativeHandle(ref, () => ({
        setHighlight: (masterStep: number, trackStep?: HighlightTrackStep) => {
            const step = masterStep === -1 || !trackStep ? masterStep : trackStep(rowKey);
            if (step === -1) {
                if (lastActiveIndexRef.current !== -1) { setStepPlayhead(stepRefs.current[lastActiveIndexRef.current], false); lastActiveIndexRef.current = -1; }
                lastStepRef.current = -1;
                return;
            }
            lastStepRef.current = step;
            updateClasses(step);
        }
    }));

    useLayoutEffect(() => {
        const currentActive = lastActiveIndexRef.current;
        lastActiveIndexRef.current = -1;
        if (lastStepRef.current !== -1) { updateClasses(lastStepRef.current); } else { lastActiveIndexRef.current = currentActive; }
    }, [updateClasses]);

    const stepGridProps = useCallback((i: number) => ({
        stepTabIndex: focusedCell?.rowKey === rowKey && focusedCell.step === i ? 0 : -1,
        onStepRef: (el: SVGGElement | null) => onStepRef?.(rowKey, i, el),
        onGridKeyDown: (e: React.KeyboardEvent) => onStepGridKeyDown?.(rowKey, i, e),
    }), [focusedCell, rowKey, onStepRef, onStepGridKeyDown]);

    const renderedSteps = useMemo(() => {
        const stepsArray = [];
        if (viewMode === 'automation' && isSelected && onAutomationChange && automationParam) {
             const values = automation?.[automationParam] ?? [];
             for (let i = 0; i < columns; i++) {
                 const val = values[i] ?? 0.5;
                 stepsArray.push(
                    <AutomationStep
                        key={i} stepIndex={i} value={val} rowKey={rowKey} rowLabel={label}
                        onChange={onAutomationChange} refsArray={stepRefs}
                    />
                 );
             }
        } else if (viewMode === 'automation' && !isSelected) {
            let skipCount = 0;
            for (let i = 0; i < columns; i++) {
                if (skipCount > 0) { skipCount--; continue; }
                const stepData = steps[i];
                const length = stepData?.length || 1;
                stepsArray.push(<SvgStep key={i} stepIndex={i} active={!!stepData} note={stepData ? stepData.note : null} length={length} isSlide={!!stepData?.slide} refsArray={stepRefs} rowLabel={label} rowKey={rowKey} onToggle={onToggle} onRightMouseDown={onRightMouseDown} onEditLength={onEditLength} onSelectionStart={onSelectionStart} onSelectionEnter={onSelectionEnter} isRangeSelected={false} restNote={stepData ? null : rests?.[i]?.note ?? null} reverse={stepData?.reverse} beatSize={stepsPerBeat} outOfLoop={i >= loopLength} lockMarks={lockMarks(locks, i, length)} {...stepGridProps(i)} />);
                if (stepData && length > 1) { skipCount = length - 1; }
            }
        } else {
            let skipCount = 0;
            for (let i = 0; i < columns; i++) {
                if (skipCount > 0) { skipCount--; continue; }
                const stepData = steps[i];
                const length = stepData?.length || 1;
                let isRangeSelected = false;
                if (selectionRange) {
                    const low = Math.min(selectionRange.start, selectionRange.end);
                    const high = Math.max(selectionRange.start, selectionRange.end);
                    if (i >= low && i <= high) isRangeSelected = true;
                }
                let phonemeLabel: string | undefined = undefined;
                if (stepData && rowKey === 'sampler' && alignment) {
                    let sliceIdx = -1;
                    if (stepData.sliceIndex !== undefined) {
                        sliceIdx = stepData.sliceIndex;
                    } else if (stepData.note) {
                        const noteMidi = noteToMidi(stepData.note);
                        if (noteMidi !== null) sliceIdx = noteMidi - 60;
                    }
                    if (sliceIdx >= 0 && alignment.phonemes[sliceIdx]) {
                        phonemeLabel = alignment.phonemes[sliceIdx].phoneme;
                    }
                }
                stepsArray.push(<SvgStep key={i} stepIndex={i} active={!!stepData} note={stepData ? stepData.note : null} length={length} isSlide={!!stepData?.slide} refsArray={stepRefs} rowLabel={label} rowKey={rowKey} onToggle={onToggle} onRightMouseDown={onRightMouseDown} onEditLength={onEditLength} onSelectionStart={onSelectionStart} onSelectionEnter={onSelectionEnter} isRangeSelected={isRangeSelected} phonemeLabel={phonemeLabel} restNote={stepData ? null : rests?.[i]?.note ?? null} retrigger={stepData?.retrigger} reverse={stepData?.reverse} beatSize={stepsPerBeat} outOfLoop={i >= loopLength} lockMarks={lockMarks(locks, i, length)} {...stepGridProps(i)} />);
                if (stepData && length > 1) { skipCount = length - 1; }
            }
        }
        return stepsArray;
    }, [viewMode, isSelected, onAutomationChange, automationParam, automation, rests, locks, steps, label, rowKey, onToggle, onRightMouseDown, onEditLength, onSelectionStart, onSelectionEnter, selectionRange, alignment, stepGridProps, columns, loopLength, stepsPerBeat]);


    const handleRowClick = useCallback(() => onSelectRow(rowKey), [onSelectRow, rowKey]);
    const handleRowKeyDown = useCallback((e: React.KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectRow(rowKey);
        }
    }, [onSelectRow, rowKey]);

    const renderedTrackSlots = useMemo(() => (
        <TrackSlotStrip activeSlot={activeSlot} trackSlots={trackSlots} trackKey={rowKey} onSelect={onSelectSlot} isRowSelected={isSelected} />
    ), [activeSlot, trackSlots, rowKey, onSelectSlot, isSelected]);

    return (
        <g role="row" transform={`translate(0, ${rowIndex * rowPitch})`}>
            <g transform={labelScale === 1 ? undefined : `scale(${labelScale})`}>
            <g className="track-label" onClick={handleRowClick} cursor="pointer" role="rowheader" tabIndex={0} aria-label={`Select ${label} track, ${isSelected ? "Selected" : "Unselected"}`} aria-description="Left-click to select row. Right-click for options." aria-pressed={isSelected} onKeyDown={handleRowKeyDown}>
                {isSelected && (
                    <rect
                        x={-10}
                        y={8}
                        width={4}
                        height={36}
                        fill={rowKey === 'bass2' ? '#ff0066' : '#3fa34d'}
                        rx={2}
                        style={rowKey === 'bass2' ? { filter: 'drop-shadow(0 0 6px rgba(255,0,102,0.8))' } : undefined}
                    />
                )}
                {/* TB-303 style accent for bass2 when selected */}
                {rowKey === 'bass2' && isSelected && (
                    <rect x={-15} y={6} width={2} height={40} fill="#ff0066" opacity={0.3} rx={1} />
                )}
                <text
                    x={-20}
                    y={30}
                    textAnchor="end"
                    fontFamily="Orbitron, monospace"
                    fontSize={12}
                    fill={rowKey === 'bass2' ? (isSelected ? '#ff0066' : '#9ca3af') : (isSelected ? '#3fa34d' : '#5a6b60')}
                    fontWeight={isSelected ? 'bold' : 'normal'}
                    style={{
                        textShadow: isSelected
                            ? (rowKey === 'bass2' ? '0 0 10px rgba(255,0,102,0.7)' : '0 0 8px rgba(63,163,77,0.5)')
                            : 'none',
                        letterSpacing: rowKey === 'bass2' ? '0.05em' : 'normal'
                    }}
                >
                    {label.toUpperCase()}
                </text>
                {/* TB-303 silver/chrome hint line */}
                {rowKey === 'bass2' && (
                    <line x1={-65} y1={36} x2={-20} y2={36} stroke={isSelected ? '#ff0066' : '#4b5563'} strokeWidth={1} opacity={isSelected ? 0.5 : 0.3} />
                )}
            </g>
            <g transform="translate(0, 1)">
                <PianoRollChip trackKey={rowKey} label={label} />
            </g>
            <g transform="translate(0, 16)">
                <TrackMuteSoloButtons trackKey={rowKey} label={label} />
            </g>
            <g transform="translate(0, 33)">
                <TrackLoopLengthChip trackKey={rowKey} label={label} />
            </g>
            <g transform="translate(30, 16)">
                {renderedTrackSlots}
            </g>
            </g>
            {/* The steps carry their own TIMELINE_X offset. */}
            <g style={{ transform: `${timelineScaleX} scaleY(${stepScaleY})`, transformOrigin: '0 0' }}>
                <GridIndicators columns={columns} stepsPerBeat={stepsPerBeat} stepsPerBar={stepsPerBar} />
                {renderedSteps}
            </g>
        </g>
    )
}), (prev: SequencerRowProps, next: SequencerRowProps) => {
    return (
        prev.rowKey === next.rowKey &&
        prev.label === next.label &&
        prev.rowIndex === next.rowIndex &&
        prev.isSelected === next.isSelected &&
        prev.activeSlot === next.activeSlot &&
        prev.viewMode === next.viewMode &&
        prev.automationParam === next.automationParam &&
        prev.selectionRange?.start === next.selectionRange?.start &&
        prev.selectionRange?.end === next.selectionRange?.end &&
        // ⚡ Bolt: Relying on reference equality since useAppState performs immutable updates via shallow cloning.
        // This avoids deep arraysEqual checks on 256 items per row per render.
        prev.steps === next.steps &&
        prev.automation === next.automation &&
        prev.trackSlots === next.trackSlots &&
        prev.alignment === next.alignment &&
        prev.focusedCell?.rowKey === next.focusedCell?.rowKey &&
        prev.focusedCell?.step === next.focusedCell?.step &&
        prev.columns === next.columns &&
        prev.loopLength === next.loopLength &&
        prev.stepsPerBeat === next.stepsPerBeat &&
        prev.stepsPerBar === next.stepsPerBar
    );
});
