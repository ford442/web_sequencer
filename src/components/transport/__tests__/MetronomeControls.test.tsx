import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { metronomeSettings, parseMetronomeSettings } from '@/audio/metronome/settings';
import { transportMixStore } from '@/stores/transportMixStore';
import { MetronomeControls } from '../MetronomeControls';

beforeEach(() => {
    localStorage.clear();
    transportMixStore.reset();
    act(() => metronomeSettings.set(parseMetronomeSettings(null)));
});

describe('MetronomeControls', () => {
    it('sets click, count-in and level from the panel, and closes on Escape', () => {
        render(<MetronomeControls />);
        const button = screen.getByRole('button', { name: 'Metronome: When recording' });
        fireEvent.click(button);
        fireEvent.change(screen.getByRole('combobox', { name: 'Metronome clicks' }), { target: { value: 'always' } });
        fireEvent.change(screen.getByRole('combobox', { name: 'Count-in before recording' }), { target: { value: '4' } });
        fireEvent.change(screen.getByRole('slider', { name: 'Metronome level' }), { target: { value: '0.25' } });
        expect(metronomeSettings.getSnapshot()).toEqual({ mode: 'always', countInBars: 4, level: 0.25 });
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByRole('dialog', { name: 'Metronome' })).toBeNull();
        expect(document.activeElement).toBe(button);
    });

    it('closes on a press outside, not on one inside', () => {
        render(<MetronomeControls />);
        fireEvent.click(screen.getByRole('button', { name: /^Metronome/ }));
        fireEvent.pointerDown(screen.getByRole('slider', { name: 'Metronome level' }));
        expect(screen.getByRole('dialog', { name: 'Metronome' })).toBeTruthy();
        fireEvent.pointerDown(document.body);
        expect(screen.queryByRole('dialog', { name: 'Metronome' })).toBeNull();
    });

    it('taps the tempo by the time of the press, and not while an external clock leads', () => {
        const press = (el: HTMLElement, timeStamp: number) => {
            const event = new Event('pointerdown', { bubbles: true });
            Object.defineProperty(event, 'timeStamp', { value: timeStamp });
            fireEvent(el, event);
        };
        const { rerender } = render(<MetronomeControls />);
        const tap = screen.getByRole('button', { name: 'Tap tempo' });
        [1000, 1400, 1800].forEach((ms) => press(tap, ms));
        expect(transportMixStore.getSnapshot().tempo).toBe(150);
        rerender(<MetronomeControls tempoLocked />);
        expect((tap as HTMLButtonElement).disabled).toBe(true);
    });
});
