import React, { forwardRef, useImperativeHandle, useRef, useCallback, useLayoutEffect, memo, useMemo } from 'react';
import { MelodicStep } from './MelodicStep';
import { GridIndicators } from './GridIndicators';
import { TrackSlotStrip } from './sequencer/TrackSlotButton';
import { MAX_LABEL_SCALE } from './sequencer/stepHitGeometry';
import { TrackMuteSoloButtons } from './sequencer/TrackMuteSoloButtons';
import { TrackLoopLengthChip } from './sequencer/TrackLoopLengthChip';
import { PianoRollChip } from './sequencer/PianoRollChip';
import type { HighlightTrackStep } from './sequencer/SequencerRow';
import { NUM_STEPS } from '../constants';
import { noteToMidi } from '../utils/musicTheory';
import type { Note, PartSequence, TrackKey } from '../types';
import { setStepPlayhead } from './sequencer/playhead';

/**
 * MelodicSequencerRow - Sequencer row for Melodic Lyric Mode
 * 
 * Displays sampler steps with pitch-based height visualization.
 * Each step shows the note pitch and can be dragged to change pitch.
 */

export interface MelodicSequencerRowHandle {
  setHighlight: (step: number, trackStep?: HighlightTrackStep) => void;
}

interface MelodicSequencerRowProps {
  rowKey: TrackKey;
  label: string;
  rowIndex: number;
  /** Sampler steps; `pitch` (MIDI) overrides the note name when present. */
  steps: ((Note & { pitch?: number }) | null)[];
  isSelected: boolean;
  activeSlot: number;
  trackSlots: (PartSequence | PartSequence[] | null)[];
  onToggle: (k: TrackKey, i: number, e: React.PointerEvent) => void;
  onPitchChange?: (k: TrackKey, i: number, pitch: number) => void;
  onEditLength: (k: TrackKey, i: number, len: number) => void;
  onSelectRow: (k: TrackKey) => void;
  onSelectSlot: (k: TrackKey, slot: number) => void;
  /** Columns to draw: the longest of the pattern and every track loop. */
  columns?: number;
  /** The sampler's own loop length; steps at or past it render as out of loop. */
  loopLength?: number;
  stepsPerBeat?: number;
  stepsPerBar?: number;
}

export const MelodicSequencerRow = memo(forwardRef<MelodicSequencerRowHandle, MelodicSequencerRowProps>(
  (props, ref) => {
    const {
      rowKey,
      label,
      rowIndex,
      steps,
      isSelected,
      activeSlot,
      trackSlots,
      onToggle,
      onPitchChange,
      onEditLength,
      onSelectRow,
      onSelectSlot,
      columns = NUM_STEPS,
      loopLength = columns,
      stepsPerBeat = 4,
      stepsPerBar = 16,
    } = props;

    const stepRefs = useRef<(SVGGElement | null)[]>([]);
    const lastStepRef = useRef(-1);
    const lastActiveIndexRef = useRef(-1);
    const stepsRef = useRef(steps);
    const rafRef = useRef<number | null>(null);

    useLayoutEffect(() => {
      stepsRef.current = steps;
    }, [steps]);

    const updateClasses = useCallback((step: number) => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
      }

      rafRef.current = requestAnimationFrame(() => {
        let newActiveIndex = -1;

        // Find which step should be highlighted based on current sequencer step
        for (let i = step; i >= 0; i--) {
          if (stepRefs.current[i]) {
            const length = stepsRef.current[i]?.length || 1;
            if (i + length > step) {
              newActiveIndex = i;
            }
            break;
          }
        }

        if (newActiveIndex !== lastActiveIndexRef.current) {
          if (lastActiveIndexRef.current !== -1) {
            setStepPlayhead(stepRefs.current[lastActiveIndexRef.current], false);
          }
          if (newActiveIndex !== -1) {
            setStepPlayhead(stepRefs.current[newActiveIndex], true);
          }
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
          if (lastActiveIndexRef.current !== -1) {
            setStepPlayhead(stepRefs.current[lastActiveIndexRef.current], false);
            lastActiveIndexRef.current = -1;
          }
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
      if (lastStepRef.current !== -1) {
        updateClasses(lastStepRef.current);
      } else {
        lastActiveIndexRef.current = currentActive;
      }
    }, [updateClasses]);

    // Render steps
    const renderedSteps = useMemo(() => {
        const stepsArray = [];
        let skipCount = 0;

        for (let i = 0; i < columns; i++) {
          if (skipCount > 0) {
            skipCount--;
            continue;
          }

          const stepData = steps[i];
          const length = stepData?.length || 1;
          const isActive = !!stepData;

          // Default pitch for new notes is C4 (60)
          // If note string exists but pitch doesn't, convert
          let pitch = 60;
          if (stepData?.pitch !== undefined) {
              pitch = stepData.pitch;
          } else if (stepData?.note) {
              // Display only: an unparseable name draws at the default height.
              pitch = noteToMidi(stepData.note) ?? 60;
          }

          const phonemeIndex = stepData?.sliceIndex; // Use sliceIndex as phoneme index
          const phonemes = stepData?.phonemes; // Pass phoneme data for display

          stepsArray.push(
            <MelodicStep
              key={i}
              stepIndex={i}
              active={isActive}
              note={stepData?.note || null}
              pitch={pitch}
              phonemeIndex={phonemeIndex}
              phonemes={phonemes}
              length={length}
              isSlide={!!stepData?.slide}
              isCurrent={false} /* Handled by ref manipulation below */
              rowLabel={label}
              rowKey={rowKey}
              refsArray={stepRefs}
              onToggle={onToggle}
              onPitchChange={onPitchChange}
              onEditLength={onEditLength}
              reverse={stepData?.reverse}
              beatSize={stepsPerBeat}
              outOfLoop={i >= loopLength}
            />
          );

          if (stepData && length > 1) {
            skipCount = length - 1;
          }
        }
        return stepsArray;
    }, [steps, label, rowKey, onToggle, onPitchChange, onEditLength, columns, loopLength, stepsPerBeat]);

      const handleRowClick = useCallback(() => onSelectRow(rowKey), [onSelectRow, rowKey]);
      const handleRowKeyDown = useCallback((e: React.KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelectRow(rowKey);
        }
      }, [onSelectRow, rowKey]);

    const renderedTrackSlots = useMemo(() => (
      <TrackSlotStrip
        activeSlot={activeSlot}
        trackSlots={trackSlots}
        trackKey={rowKey}
        onSelect={onSelectSlot}
      />
    ), [activeSlot, trackSlots, rowKey, onSelectSlot]);

    return (
      <g transform={`translate(0, ${rowIndex * 80})`}>
        <g transform={`scale(${MAX_LABEL_SCALE})`}>
        {/* Track label */}
        <g
          className="track-label"
            onClick={handleRowClick}
          cursor="pointer"
          role="button"
          tabIndex={0}
          aria-label={`Select ${label} track`}
          aria-description="Left-click to select row. Right-click for options."
          aria-pressed={isSelected}
          onKeyDown={handleRowKeyDown}
        >
          {isSelected && (
            <rect x={-10} y={8} width={4} height={36} fill="#3fa34d" rx={2} />
          )}
          <text
            x={-20}
            y={30}
            textAnchor="end"
            fontFamily="Orbitron, monospace"
            fontSize={12}
            fill={isSelected ? '#3fa34d' : '#5a6b60'}
            fontWeight={isSelected ? 'bold' : 'normal'}
            style={{ textShadow: isSelected ? '0 0 8px rgba(63,163,77,0.5)' : 'none' }}
          >
            {label.toUpperCase()}
          </text>
        </g>

        <g transform="translate(0, 1)">
          <PianoRollChip trackKey={rowKey} label={label} />
        </g>

        {/* Mute / solo */}
        <g transform="translate(0, 16)">
          <TrackMuteSoloButtons trackKey={rowKey} label={label} />
        </g>
        <g transform="translate(0, 33)">
          <TrackLoopLengthChip trackKey={rowKey} label={label} />
        </g>

        {/* Pattern slots */}
        <g transform="translate(30, 16)">
          {renderedTrackSlots}
        </g>
        </g>

        {/* Grid indicators and Steps wrapped in zoom scale */}
        <g style={{ transform: 'scaleX(var(--zoom-level))', transformOrigin: 'left' }} transform="translate(220, 0)">
            <GridIndicators columns={columns} stepsPerBeat={stepsPerBeat} stepsPerBar={stepsPerBar} />
            {renderedSteps}
        </g>
      </g>
    );
  }
), (prev: Readonly<MelodicSequencerRowProps>, next: Readonly<MelodicSequencerRowProps>) => {
    return (
        prev.rowKey === next.rowKey &&
        prev.label === next.label &&
        prev.rowIndex === next.rowIndex &&
        prev.isSelected === next.isSelected &&
        prev.activeSlot === next.activeSlot &&
        // ⚡ Bolt: Relying on reference equality since useAppState performs immutable updates via shallow cloning.
        // This avoids deep arraysEqual checks on 256 items per row per render.
        prev.steps === next.steps &&
        prev.trackSlots === next.trackSlots &&
        prev.columns === next.columns &&
        prev.loopLength === next.loopLength &&
        prev.stepsPerBeat === next.stepsPerBeat &&
        prev.stepsPerBar === next.stepsPerBar
    );
});

export default MelodicSequencerRow;
