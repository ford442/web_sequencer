import '@testing-library/jest-dom';
import { useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArrangementView } from '../../ArrangementView';
import { createArrangement, placeClip } from '@/arrangement/model';
import { arrangementPlayhead } from '@/arrangement/playhead';
import type { TrackKey } from '@/constants/appDefaults';
import { tempoMapStore } from '@/stores/tempoMapStore';
import { transportMixStore } from '@/stores/transportMixStore';

const SLOTS = { partA: 0, partB: 0, bass2: 0, kick: 0, snare: 0, closedHat: 0, openHat: 0, sampler: 0 } as Record<TrackKey, number>;
const METER = { stepCount: 16, timeSignature: [4, 4] as [number, number], trackLengths: {} };
/** Eight bars; the clip is bars 5 and 6. */
const SONG = placeClip(createArrangement(128), { id: 'c', track: 'kick', patternSlot: 0, startStep: 64, lengthSteps: 32, loop: true });

function Harness() {
    const [arrangement, setArrangement] = useState(SONG);
    return (
        <ArrangementView
            arrangement={arrangement} meter={METER} activeTrackSlots={SLOTS} isSongModeActive
            onSetIsSongModeActive={vi.fn()} getFreezeInput={vi.fn()} onEdit={(u) => setArrangement((p) => u(p))}
            onUndo={vi.fn()} onRedo={vi.fn()} canUndo={false} canRedo={false} onClose={vi.fn()}
        />
    );
}

const tempoEvents = () => tempoMapStore.getSnapshot()?.tempo.map((e) => [e.beat, e.bpm, e.curve]) ?? [];
const meterEvents = () => tempoMapStore.getSnapshot()?.meter.map((e) => [e.bar, e.numerator, e.denominator]) ?? [];
const point = (at: string) => screen.getByRole('slider', { name: `Tempo at ${at}` });

const reset = () => {
    tempoMapStore.reset();
    transportMixStore.setTempo(120);
    transportMixStore.setTimeSignature([4, 4]);
    arrangementPlayhead.publish(-1);
};

describe('tempo lane', () => {
    beforeEach(reset);
    afterEach(() => act(reset));

    it('adds a point where the lane is double-clicked, on a beat, and edits it in numbers', () => {
        render(<Harness />);
        expect(screen.getByText('120 BPM throughout')).toBeInTheDocument();
        // Bar zoom: 12 px a step, 48 a beat. The lane spans 100 … 140 BPM, 120 in its middle.
        const lane = screen.getByTitle('Double-click to add a tempo point');
        fireEvent.doubleClick(lane, { clientX: 48 * 16 + 5, clientY: 22.5 });
        expect(tempoEvents()).toEqual([[16, 120, 'step']]);

        const bpm = screen.getByRole('spinbutton', { name: 'BPM' });
        fireEvent.change(bpm, { target: { value: '9' } });
        fireEvent.change(bpm, { target: { value: '92.5' } });
        expect(tempoEvents()).toEqual([[16, 120, 'step']]);
        fireEvent.keyDown(bpm, { key: 'Enter' });
        fireEvent.change(screen.getByRole('combobox', { name: 'THEN' }), { target: { value: 'ramp' } });
        expect(tempoEvents()).toEqual([[16, 92.5, 'ramp']]);
        expect(point('5.1.1')).toHaveAttribute('aria-valuetext', '92.5 BPM, ramps to the next point');
    });

    it('commits a drag once, on release', () => {
        tempoMapStore.set({ tempo: [{ id: 'a', beat: 16, bpm: 100, curve: 'step' }], meter: [] });
        render(<Harness />);
        const writes = vi.fn();
        const off = tempoMapStore.subscribe(writes);
        fireEvent.pointerDown(point('5.1.1'), { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
        fireEvent.pointerMove(point('5.1.1'), { pointerId: 1, clientX: 50, clientY: -10 });
        fireEvent.pointerMove(point('5.2.1'), { pointerId: 1, clientX: 97, clientY: -10 });
        expect(writes).not.toHaveBeenCalled();
        fireEvent.pointerUp(point('5.3.1'), { pointerId: 1 });
        off();
        expect(writes).toHaveBeenCalledTimes(1);
        // 100 … 120 is drawn on 90 … 130 over 27 px: 10 px up is 15 BPM.
        expect(tempoEvents()).toEqual([[18, 115, 'step']]);
    });

    it('is edited from the keyboard', () => {
        tempoMapStore.set({ tempo: [{ id: 'a', beat: 16, bpm: 100, curve: 'step' }], meter: [] });
        render(<Harness />);
        fireEvent.keyDown(point('5.1.1'), { key: 'ArrowUp' });
        fireEvent.keyDown(point('5.1.1'), { key: 'ArrowUp', altKey: true });
        fireEvent.keyDown(point('5.1.1'), { key: 'r' });
        fireEvent.keyDown(point('5.1.1'), { key: 'ArrowLeft' });
        expect(tempoEvents()).toEqual([[15, 101.1, 'ramp']]);
        fireEvent.keyDown(point('4.4.1'), { key: 'Delete' });
        expect(tempoMapStore.getSnapshot()).toBeNull();
    });

    it('puts a meter change on the ruler, and the bars after it follow', () => {
        render(<Harness />);
        const clip = () => screen.getByRole('button', { name: /^KICK clip/ });
        expect(clip()).toHaveAccessibleName(/at 5\.1\.1, 2 bars/);
        act(() => arrangementPlayhead.publish(40));
        fireEvent.click(screen.getByRole('button', { name: 'Add a time signature change at the playhead' }));
        expect(meterEvents()).toEqual([[2, 4, 4]]);
        fireEvent.change(screen.getByRole('combobox', { name: 'METER' }), { target: { value: '3/4' } });
        expect(meterEvents()).toEqual([[2, 3, 4]]);
        // Bar 3 is step 32; at 12 steps a bar, step 64 is 2 bars and 2 beats on.
        expect(clip()).toHaveAccessibleName(/at 5\.3\.1, 32 steps/);

        const marker = () => screen.getByRole('button', { name: /^Time signature 3\/4/ });
        fireEvent.keyDown(marker(), { key: 'ArrowRight' });
        fireEvent.keyDown(marker(), { key: 'ArrowRight' });
        expect(marker()).toHaveAccessibleName('Time signature 3/4 from bar 5');
        expect(clip()).toHaveAccessibleName(/at 5\.1\.1, 32 steps/);
        fireEvent.click(within(screen.getByRole('region', { name: 'Arrangement timeline' })).getByRole('button', { name: 'DELETE' }));
        expect(tempoMapStore.getSnapshot()).toBeNull();
    });

    it('lengthens the song by a bar of the meter at its end', () => {
        tempoMapStore.set({ tempo: [], meter: [{ id: 'm', bar: 4, numerator: 3, denominator: 4 }] });
        render(<Harness />);
        // 64 steps of 4/4, then 64 in bars of 12: the end is inside bar 10, and goes to its bar line.
        expect(screen.getByText('LEN 128 steps')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Lengthen arrangement by one bar' }));
        expect(screen.getByText('LEN 10 bars')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Lengthen arrangement by one bar' }));
        expect(screen.getByText('LEN 11 bars')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Shorten arrangement by one bar' }));
        expect(screen.getByText('LEN 10 bars')).toBeInTheDocument();
    });
});
