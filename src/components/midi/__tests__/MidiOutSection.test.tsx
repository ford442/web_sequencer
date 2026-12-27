import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { midiNoteOut } from '../../../midi/noteOut';
import { midiPortManager } from '../../../midi/MidiPortManager';
import { midiOutStore } from '../../../stores/midiOutStore';
import { MidiOutSection } from '../MidiOutSection';

const withWebMidi = () => {
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { requestMIDIAccess: vi.fn() }));
    vi.spyOn(midiPortManager, 'ensureAccess').mockResolvedValue(null);
};

describe('MidiOutSection', () => {
    afterEach(() => {
        cleanup();
        localStorage.clear();
        midiOutStore.reset();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    // The panel reaches the scheduler through the store: a broken link would be a silently dead button.
    it('PANIC reaches the scheduler', () => {
        withWebMidi();
        const panic = vi.spyOn(midiNoteOut, 'panic').mockImplementation(() => {});
        render(<MidiOutSection />);
        fireEvent.click(screen.getByRole('button', { name: 'PANIC' }));
        expect(panic).toHaveBeenCalledOnce();
    });

    it('lists the eight tracks and routes one', () => {
        withWebMidi();
        render(<MidiOutSection />);
        expect(screen.getAllByTestId(/^midi-activity-/)).toHaveLength(8);
        fireEvent.change(screen.getByLabelText('KICK destination'), { target: { value: 'both' } });
        expect(midiOutStore.getSnapshot().routes.kick.destination).toBe('both');
        expect(screen.getByLabelText('KICK note number')).toHaveProperty('value', '36');
    });

    it('says so when the browser has no Web MIDI', () => {
        render(<MidiOutSection />);
        expect(screen.getByRole('alert').textContent).toContain('no Web MIDI');
    });
});
