import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveProject } from '@/collab/liveProject';
import { startLiveProject, stopLiveProject } from '@/collab/liveProjectRuntime';
import { midiPortManager } from '@/midi/MidiPortManager';
import { locksAt } from '@/sequencer/paramLocks/locks';
import { stepHold } from '@/sequencer/paramLocks/stepHold';
import { instrumentStore } from '@/stores/instrumentStore';
import { midiMapStore } from '@/stores/midiMapStore';
import { patternStore } from '@/stores/patternStore';
import { samplerBanksStore } from '@/stores/samplerBanksStore';
import type { PartSequence } from '@/types';
import { makeMidiControlId } from '@/types/midi';
import { useAppState } from '../useAppState';

describe('useAppState step interactions', () => {
  it('selects an active step on first click instead of toggling it off', () => {
    const { result } = renderHook(() => useAppState());

    act(() => {
      result.current.setPattern((prev) => {
        const copy = { ...prev };
        copy.partA = { ...copy.partA, steps: [...copy.partA.steps] };
        copy.partA.steps[0] = { note: 'C4', velocity: 1, length: 1, slide: false };
        return copy;
      });
    });

    expect(result.current.pattern.partA.steps[0]).not.toBeNull();

    act(() => {
      result.current.handleStepToggle('partA', 0, {
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        preventDefault: vi.fn(),
      });
    });

    expect(result.current.pattern.partA.steps[0]).not.toBeNull();
    expect(result.current.selection).toEqual({ trackKey: 'partA', startStep: 0, endStep: 0 });
  });

  it('keeps draw-enter from painting neighboring steps', () => {
    const { result } = renderHook(() => useAppState());

    act(() => {
      result.current.handleStepToggle('partA', 2, {
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        preventDefault: vi.fn(),
      });
    });

    expect(result.current.pattern.partA.steps[2]).not.toBeNull();

    act(() => {
      result.current.handleDrawEnter();
    });

    expect(result.current.pattern.partA.steps[3]).toBeNull();
  });
});

describe('useAppState parameter locks', () => {
  const lockAt = (result: { current: ReturnType<typeof useAppState> }, step: number) => locksAt(result.current.pattern.partA, step);

  const emptyStorage = samplerBanksStore.getSnapshot().trackStorage;
  const resetSlots = () => {
    samplerBanksStore.setTrackStorage(emptyStorage);
    samplerBanksStore.setActiveTrackSlots((slots) => ({ ...slots, partA: 0 }));
  };

  beforeEach(() => {
    patternStore.reset();
    resetSlots();
    instrumentStore.reset();
    startLiveProject();
  });
  afterEach(() => {
    stepHold.clear();
    midiMapStore.reset();
    stopLiveProject();
    patternStore.reset();
    resetSlots();
  });

  it('a knob under a held step edits the lock, not the patch; undo takes it back', () => {
    const { result } = renderHook(() => useAppState());
    const cutoff = instrumentStore.getParams().synthA.filterCutoff;
    act(() => { stepHold.latch({ track: 'partA', step: 4 }, null); });
    act(() => {
      liveProject.beginGesture();
      result.current.onSynthAParamChange('filterCutoff', 0.9);
    });
    expect(lockAt(result, 4)).toEqual({ filterCutoff: 0.9 });
    expect(instrumentStore.getParams().synthA.filterCutoff).toBe(cutoff);
    // The slot the pattern is stored in has it too: switching and song mode read that.
    expect(locksAt(samplerBanksStore.getSnapshot().trackStorage.partA[0] as PartSequence, 4)).toEqual({ filterCutoff: 0.9 });

    act(() => { expect(liveProject.undo()).toBe(true); });
    expect(lockAt(result, 4)).toBeNull();
    act(() => { stepHold.clear(); });
    act(() => { result.current.onSynthAParamChange('filterCutoff', 0.5); });
    expect(instrumentStore.getParams().synthA.filterCutoff).toBe(4000);
    expect(lockAt(result, 4)).toBeNull();
  });

  it('copying a pattern to an empty slot copies its locks, and each slot then keeps its own', () => {
    const { result } = renderHook(() => useAppState());
    const lock = (value: number) => {
      act(() => { stepHold.latch({ track: 'partA', step: 0 }, null); });
      act(() => { result.current.onSynthAParamChange('filterCutoff', value); });
      act(() => { stepHold.clear(); });
    };
    lock(0.3);
    act(() => { result.current.handleTrackSlotClick('partA', 5); }); // empty: takes a copy
    expect(lockAt(result, 0)).toEqual({ filterCutoff: 0.3 });
    lock(0.7);
    act(() => { result.current.handleTrackSlotClick('partA', 0); });
    expect(lockAt(result, 0)).toEqual({ filterCutoff: 0.3 });
    act(() => { result.current.handleTrackSlotClick('partA', 5); });
    expect(lockAt(result, 0)).toEqual({ filterCutoff: 0.7 });
  });

  it('a mapped MIDI knob turned under a held step writes a lock', () => {
    let send: (deviceId: string, data: Uint8Array) => void = () => {};
    vi.spyOn(midiPortManager, 'onChannelMessage').mockImplementation((listener) => {
      send = listener as typeof send;
      return () => {};
    });
    const { result } = renderHook(() => useAppState());
    midiMapStore.touchControl(makeMidiControlId('synthA', 'filterCutoff'));
    midiMapStore.setLearnMode(true);
    act(() => { send('', new Uint8Array([0xb0, 74, 1])); }); // learns CC 74
    act(() => { stepHold.latch({ track: 'partA', step: 8 }, null); });
    act(() => { send('', new Uint8Array([0xb0, 74, 127])); });
    expect(lockAt(result, 8)).toEqual({ filterCutoff: 1 });
    vi.restoreAllMocks();
  });
});
