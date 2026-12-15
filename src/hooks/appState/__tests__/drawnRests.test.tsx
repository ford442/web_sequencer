/**
 * Hand-drawn ReBirth rest steps (divergence 2, docs/audio-engine/openrb338-voice.md):
 * Alt + click (or Alt + Enter) on an empty SYNTH A / SYNTH B / BASS 2 step draws
 * a rest, again takes it off; the grid shows it on the empty step.
 */
import { act, render, renderHook, screen } from '@testing-library/react';
import { useLayoutEffect, useRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Pattern } from '../../../types';
import type { TrackKey } from '../../../constants/appDefaults';
import { UPDATED_INITIAL_PATTERN, getInitialTrackStorage } from '../../../constants/appDefaults';
import { usePatternHandlers } from '../usePatternHandlers';
import { SvgStep } from '../../../components/sequencer/SvgStep';

function useHarness(initial: Pattern) {
    const [pattern, setPattern] = useState(initial);
    const patternRef = useRef(pattern);
    useLayoutEffect(() => { patternRef.current = pattern; }, [pattern]);
    const [trackStorage, setTrackStorage] = useState(() => getInitialTrackStorage(initial));
    const trackStorageRef = useRef(trackStorage);
    useLayoutEffect(() => { trackStorageRef.current = trackStorage; }, [trackStorage]);
    const activeTrackSlotsRef = useRef({ partA: 0, partB: 0, bass2: 0, kick: 0, snare: 0, closedHat: 0, openHat: 0, sampler: 0 } as Record<TrackKey, number>);
    const handlers = usePatternHandlers({
        patternRef, setPattern, activeSamplerBankRef: useRef(0),
        contextMenu: null, setContextMenu: vi.fn(), setSelection: vi.fn(),
        trackStorageRef, activeTrackSlotsRef, setTrackStorage, setActiveTrackSlots: vi.fn(), setSelectedTrack: vi.fn(),
    });
    return { pattern, trackStorage, ...handlers };
}

const alt = () => ({ altKey: true, ctrlKey: false, metaKey: false, preventDefault: vi.fn() });

describe('hand-drawn rest steps', () => {
    const initial: Pattern = {
        ...UPDATED_INITIAL_PATTERN,
        partB: { steps: Array.from({ length: 16 }, (_, i) => (i === 0 ? { note: 'D#2', velocity: 1, length: 1 } : null)) },
    };

    it('Alt on an empty 303 step draws a rest at the note before it, and again takes it off', () => {
        const { result } = renderHook(() => useHarness(initial));
        act(() => result.current.handleStepToggle('partB', 3, alt()));
        expect(result.current.pattern.partB.rests?.[3]).toEqual({ note: 'D#2', velocity: 0.8, length: 0.5 });
        expect(result.current.pattern.partB.steps[3]).toBeNull();
        // the slot in track storage follows, so a slot switch keeps it
        expect((result.current.trackStorage.partB[0] as { rests?: unknown[] }).rests?.[3]).toBeTruthy();

        act(() => result.current.handleStepToggle('partB', 3, alt()));
        expect(result.current.pattern.partB.rests).toBeUndefined();
    });

    it('Alt on a note still toggles its slide, and a plain click on a rest step puts a note there', () => {
        const { result } = renderHook(() => useHarness(initial));
        act(() => result.current.handleStepToggle('partB', 0, alt()));
        expect(result.current.pattern.partB.steps[0]?.slide).toBe(true);
        expect(result.current.pattern.partB.rests).toBeUndefined();

        act(() => result.current.handleStepToggle('partB', 5, alt()));
        act(() => result.current.handleStepToggle('partB', 5, { ...alt(), altKey: false }));
        expect(result.current.pattern.partB.steps[5]?.note).toBe('C3');
        expect(result.current.pattern.partB.rests).toBeUndefined(); // the note replaced the rest
    });

    it('draws no rest on a drum or sampler track', () => {
        const { result } = renderHook(() => useHarness(initial));
        const before = result.current.pattern;
        act(() => result.current.handleStepToggle('kick', 2, alt()));
        act(() => result.current.handleStepToggle('sampler', 2, alt()));
        expect(result.current.pattern).toBe(before);
    });

    it('the grid shows a rest on its empty step and names it', () => {
        const props = {
            stepIndex: 3, refsArray: { current: [] }, rowLabel: 'SYNTH B', rowKey: 'partB' as TrackKey,
            onToggle: vi.fn(), onRightMouseDown: vi.fn(), onEditLength: vi.fn(),
        };
        const { rerender } = render(<svg><SvgStep {...props} active={false} restNote="D#2" /></svg>);
        expect(screen.getByTestId('rest-partB-3')).toBeTruthy();
        expect(screen.getByTestId('step-partB-3').getAttribute('aria-label')).toBe('SYNTH B step 4, Rest D#2');
        rerender(<svg><SvgStep {...props} active={false} restNote={null} /></svg>);
        expect(screen.queryByTestId('rest-partB-3')).toBeNull();
        expect(screen.getByTestId('step-partB-3').getAttribute('aria-label')).toBe('SYNTH B step 4, Inactive');
    });
});
