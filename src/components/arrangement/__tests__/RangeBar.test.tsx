import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Arrangement } from '@/types/song';
import { dragRange } from '@/arrangement/range';
import { RangeBar, RangeModeButtons } from '../RangeBar';

const empty: Arrangement = { clips: [], lengthSteps: 64 };
const LOOP = { startStep: 16, endStep: 32, mode: 'loop' } as const;

/** An `onEdit` that keeps the last arrangement. */
function editor(initial: Arrangement) {
    let now = initial;
    const onEdit = vi.fn((fn: (prev: Arrangement) => Arrangement) => { now = fn(now); });
    return { onEdit, get range() { return now.range; } };
}
const bar = (e: ReturnType<typeof editor>, range?: Arrangement['range']) =>
    render(<RangeBar range={range} pxPerStep={10} snap={4} position={String} onEdit={e.onEdit} />);

describe('dragRange', () => {
    it('snaps, keeps the ends apart, and never goes before the song', () => {
        expect(dragRange('new', LOOP, 5, 14, 4)).toMatchObject({ startStep: 4, endStep: 20 });
        expect(dragRange('new', LOOP, 18, -14, 4)).toMatchObject({ startStep: 4, endStep: 20 });
        expect(dragRange('start', LOOP, 0, 100, 4)).toMatchObject({ startStep: 31, endStep: 32 });
        expect(dragRange('end', LOOP, 0, -100, 4)).toMatchObject({ startStep: 16, endStep: 17 });
        expect(dragRange('move', LOOP, 0, -100, 4)).toMatchObject({ startStep: 0, endStep: 16 });
    });
});

describe('RangeBar', () => {
    it('sets the braces with one edit, on release', () => {
        const e = editor(empty);
        bar(e);
        const ruler = screen.getByTestId('arrangement-range');
        fireEvent.pointerDown(ruler, { button: 0, pointerId: 1, clientX: 50 });
        fireEvent.pointerMove(ruler, { pointerId: 1, clientX: 120 });
        fireEvent.pointerMove(ruler, { pointerId: 1, clientX: 190 });
        expect(e.onEdit).not.toHaveBeenCalled();
        fireEvent.pointerUp(ruler, { pointerId: 1, clientX: 190 });
        expect(e.onEdit).toHaveBeenCalledOnce();
        expect(e.range).toEqual({ startStep: 4, endStep: 20, mode: 'loop' });
    });

    it('does nothing on a click', () => {
        const e = editor(empty);
        bar(e);
        const ruler = screen.getByTestId('arrangement-range');
        fireEvent.pointerDown(ruler, { button: 0, pointerId: 1, clientX: 50 });
        fireEvent.pointerUp(ruler, { pointerId: 1, clientX: 51 });
        expect(e.onEdit).not.toHaveBeenCalled();
    });

    it('moves an end from the keyboard', () => {
        const e = editor({ ...empty, range: LOOP });
        bar(e, LOOP);
        const end = screen.getByRole('slider', { name: 'Range end' });
        expect(end.getAttribute('aria-valuenow')).toBe('32');
        fireEvent.keyDown(end, { key: 'ArrowRight' });
        expect(e.range).toEqual({ ...LOOP, endStep: 36 });
        fireEvent.keyDown(screen.getByRole('slider', { name: 'Range start' }), { key: 'ArrowLeft', altKey: true });
        expect(e.range).toMatchObject({ startStep: 15 });
    });
});

describe('RangeModeButtons', () => {
    it('switches the braces between loop and punch, starting from the fallback range', () => {
        const e = editor(empty);
        const ui = (range?: Arrangement['range']) => (
            <RangeModeButtons range={range} fallback={{ startStep: 8, endStep: 24 }} onEdit={e.onEdit} buttonClass="" idleClass="" />
        );
        const { rerender } = render(ui());
        expect(screen.getByRole('button', { name: 'OFF' }).getAttribute('aria-pressed')).toBe('true');
        fireEvent.click(screen.getByRole('button', { name: 'PUNCH' }));
        expect(e.range).toEqual({ startStep: 8, endStep: 24, mode: 'punch' });
        rerender(ui(e.range));
        expect(screen.getByRole('button', { name: 'PUNCH' }).getAttribute('aria-pressed')).toBe('true');
        fireEvent.click(screen.getByRole('button', { name: 'OFF' }));
        expect(e.range).toEqual({ startStep: 8, endStep: 24, mode: 'off' });
    });
});
