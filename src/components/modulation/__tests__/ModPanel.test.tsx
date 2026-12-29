/** The MOD panel, the ASSIGN gesture and the knob ring, over the real stores and the real project doc. */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_MOD_DESTINATIONS, MAX_MOD_SOURCES } from '../../../audio/modulation/model';
import { liveProject, undoHuman } from '../../../collab/liveProject';
import { startLiveProject, stopLiveProject } from '../../../collab/liveProjectRuntime';
import { useSynthParamHandlers } from '../../../hooks/appState/useSynthParamHandlers';
import { assignedKnobValue, assignLaneValue, modAssignStore } from '../../../sequencer/modAssign';
import { instrumentStore } from '../../../stores/instrumentStore';
import { mixerStore } from '../../../stores/mixerStore';
import { addModSource, liveModulationStore, modulationStore, setModDepth, updateModSource } from '../../../stores/modulationStore';
import { MixSlider } from '../../mixer/MixSlider';
import { FADER } from '../../mixer/controls';
import { KnobModRing } from '../KnobModRing';
import ModPanel from '../ModPanel';

const sources = () => modulationStore.getSnapshot()?.sources ?? [];
const open = () => render(<ModPanel isCompact={false} onClose={vi.fn()} />);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

function reset(): void {
    modAssignStore.set(null);
    modulationStore.reset();
    liveModulationStore.reset();
    mixerStore.reset();
    instrumentStore.refs.synthA.current = { ...instrumentStore.refs.synthA.current, filterCutoff: 3200, decay: 0.4 };
}
beforeEach(reset);
afterEach(() => {
    cleanup();
    stopLiveProject();
    reset();
    vi.unstubAllGlobals();
});

describe('the panel', () => {
    it('adds sources up to the limit, and saves nothing once the last is gone', () => {
        open();
        expect(screen.getByText(/Nothing moves on its own yet/)).toBeVisible();
        click('Add LFO');
        click('Add FOLLOWER');
        click('Add RANDOM');
        expect(sources().map((s) => s.kind)).toEqual(['lfo', 'follower', 'random']);
        for (let i = 3; i < MAX_MOD_SOURCES; i++) click('Add LFO');
        expect(screen.getByRole('button', { name: 'Add LFO' })).toBeDisabled();
        for (let i = MAX_MOD_SOURCES; i > 0; i--) fireEvent.click(screen.getAllByRole('button', { name: /^Delete / })[0]);
        expect(modulationStore.getSnapshot()).toBeNull();
    });

    it('edits an LFO: shape, sync, rate, restart', () => {
        open();
        click('Add LFO');
        const choose = (name: string, value: string) => fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });
        choose('1 LFO shape', 'square');
        choose('1 LFO rate', '1/8D');
        choose('1 LFO restart', 'note');
        choose('1 LFO track', 'kick');
        expect(sources()[0]).toMatchObject({ shape: 'square', sync: true, division: '1/8D', reset: 'note', resetTrack: 'kick' });
        click('1 LFO sync to tempo');
        fireEvent.change(screen.getByRole('slider', { name: '1 LFO rate' }), { target: { value: '1' } });
        expect(sources()[0]).toMatchObject({ sync: false, rateHz: 40 });
        choose('1 LFO shape', 'custom');
        expect(screen.getByText('1 LFO shape')).toBeVisible(); // the drawing pad
    });

    it('adds a destination from the list, sets its depth and takes it off', () => {
        open();
        click('Add RANDOM');
        const add = () => screen.getByRole('combobox', { name: 'Add a destination to 1 RANDOM' });
        fireEvent.change(add(), { target: { value: 'kick:mixGain' } });
        fireEvent.change(screen.getByRole('slider', { name: '1 RANDOM depth on KICK MIX GAIN' }), { target: { value: '-40' } });
        expect(sources()[0].destinations).toEqual([{ target: 'kick', parameter: 'mixGain', depth: -0.4 }]);
        // One parameter once, and nothing a modulator cannot move.
        const kick = within(within(add()).getByRole('group', { name: 'KICK' }));
        expect(kick.queryByRole('option', { name: 'MIX GAIN' })).toBeNull();
        expect(within(add()).queryByRole('option', { name: 'SLIDE' })).toBeNull();
        click('Remove KICK MIX GAIN from 1 RANDOM');
        expect(sources()[0].destinations).toEqual([]);
    });

    it('is undone step by step', () => {
        startLiveProject();
        open();
        act(() => {
            liveProject.beginStep('human');
            addModSource('lfo');
        });
        act(() => {
            liveProject.beginStep('human');
            updateModSource(sources()[0].id, (s) => ({ ...s, enabled: false }));
        });
        act(() => void undoHuman());
        expect(sources()[0].enabled).toBe(true);
        act(() => void undoHuman());
        expect(modulationStore.getSnapshot()).toBeNull();
    });
});

describe('ASSIGN', () => {
    const handlers = () => {
        const deps = {
            updateSynthA: vi.fn(), updateSynthB: vi.fn(), updateBass2: vi.fn(), updateKick: vi.fn(), updateSnare: vi.fn(),
            updateClosedHat: vi.fn(), updateOpenHat: vi.fn(), setSampler: vi.fn(), activeSamplerBank: 0,
            currentStepRef: { current: 0 }, samplerRef: { current: [] },
        };
        return { deps, knobs: renderHook(() => useSynthParamHandlers(deps)).result.current };
    };

    it('turns a knob\'s travel into depth, and leaves the knob alone', () => {
        open();
        click('Add LFO');
        click('Assign 1 LFO');
        const bar = screen.getByTestId('mod-assign-bar');
        expect(screen.queryByRole('region', { name: 'Modulators' })).toBeNull(); // the knobs are in reach
        const { deps, knobs } = handlers();
        act(() => knobs.onSynthAParamChange('filterCutoff', 0.65)); // from 0.4
        expect(deps.updateSynthA).not.toHaveBeenCalled();
        expect(sources()[0].destinations).toEqual([{ target: 'synthA', parameter: 'filterCutoff', depth: 0.25 }]);
        expect(bar).toHaveTextContent('SYNTH A FILTER CUTOFF +25%');
        // The knob shows where the source will take it, so a second grab goes on from there.
        expect(assignedKnobValue('synthA', 'filterCutoff')).toBeCloseTo(0.65, 9);
        act(() => knobs.onSynthAParamChange('filterCutoff', 0.1));
        expect(sources()[0].destinations).toEqual([{ target: 'synthA', parameter: 'filterCutoff', depth: -0.3 }]);

        click('DONE');
        expect(assignedKnobValue('synthA', 'filterCutoff')).toBeUndefined();
        act(() => knobs.onSynthAParamChange('filterCutoff', 0.5));
        expect(deps.updateSynthA).toHaveBeenCalledWith({ filterCutoff: 4000 });
        expect(screen.getByRole('region', { name: 'Modulators' })).toBeVisible();
    });

    it('measures DECAY as the voice hears it: its 0-1 is half the knob', () => {
        open();
        click('Add LFO');
        click('Assign 1 LFO');
        const { knobs } = handlers();
        act(() => knobs.onSynthAParamChange('decay', 0.3)); // the knob is at 0.2
        expect(sources()[0].destinations[0].depth).toBeCloseTo(0.2, 9);
        expect(assignedKnobValue('synthA', 'decay')).toBeCloseTo(0.3, 9);
    });

    it('says so when a knob cannot be modulated, and does not turn it', () => {
        open();
        click('Add LFO');
        click('Assign 1 LFO');
        const { deps, knobs } = handlers();
        act(() => knobs.handleKickChange('pitch', 0.9));
        expect(deps.updateKick).not.toHaveBeenCalled();
        expect(screen.getByRole('status')).toHaveTextContent('KICK PITCH cannot be modulated');
        for (const target of ['kick', 'snare', 'closedHat', 'openHat'] as const) act(() => void assignLaneValue(target, 'mixGain', 0.1));
        expect(sources()[0].destinations).toHaveLength(MAX_MOD_DESTINATIONS);
        act(() => void assignLaneValue('sampler', 'mixGain', 0.1));
        expect(screen.getByRole('status')).toHaveTextContent('SAMPLER MIX GAIN not added');
        expect(sources()[0].destinations).toHaveLength(MAX_MOD_DESTINATIONS);
    });

    it('takes a mixer fader, which stays put in the song', () => {
        const id = addModSource('lfo')!;
        const onSongValue = vi.fn();
        render(<MixSlider track="kick" channel="Kick" control={FADER} value={0} onSongValue={onSongValue} patternIndex={0} isCompact={false} />);
        const fader = screen.getByRole<HTMLInputElement>('slider', { name: 'Kick fader' });
        act(() => modAssignStore.set({ sourceId: id }));
        fireEvent.change(fader, { target: { value: '-20' } });
        expect(onSongValue).not.toHaveBeenCalled();
        expect(sources()[0].destinations[0]).toMatchObject({ target: 'kick', parameter: 'mixGain' });
        expect(sources()[0].destinations[0].depth).toBeLessThan(-0.2);
        expect(Number(fader.value)).toBeCloseTo(-20, 0);
        act(() => modAssignStore.set(null));
        expect(fader.value).toBe('0');
    });

    it('ends with Escape, with the panel, and when its source goes away', () => {
        const view = open();
        click('Add LFO');
        click('Assign 1 LFO');
        fireEvent.keyDown(window, { key: 'Escape' });
        expect(modAssignStore.getSnapshot()).toBeNull();

        click('Assign 1 LFO');
        act(() => modulationStore.set(null));
        expect(assignLaneValue('synthA', 'filterCutoff', 0.5)).toBe(false);
        expect(modAssignStore.getSnapshot()).toBeNull();

        click('Add LFO');
        click('Assign 1 LFO');
        view.unmount();
        expect(modAssignStore.getSnapshot()).toBeNull();
    });
});

describe('the ring of a modulated knob', () => {
    const ring = (id = 'filterCutoff') => <KnobModRing target="synthA" id={id} label="CUTOFF" value={0.4} x={0.5} y={0.5} size={0.1} />;
    const frames: FrameRequestCallback[] = [];
    let now = 0;
    /** The next frame of a 60 Hz screen. */
    const frame = () => act(() => {
        now += 1000 / 60;
        frames.splice(0).forEach((run) => run(now));
    });
    beforeEach(() => {
        frames.length = 0;
        vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => frames.push(run));
        vi.stubGlobal('cancelAnimationFrame', () => frames.splice(0));
    });
    const dot = () => screen.getByTestId('mod-dot-synthA-filterCutoff');

    it('is there only while something moves the knob', () => {
        render(<>{ring()}{ring('filterResonance')}</>);
        expect(screen.queryByRole('img')).toBeNull();
        let id = '';
        act(() => { id = addModSource('lfo')!; });
        act(() => void setModDepth(id, { target: 'synthA', parameter: 'cutoff', depth: 0.25 }));
        expect(screen.getAllByRole('img')).toEqual([screen.getByRole('img', { name: 'CUTOFF is moved by a modulator' })]);
        act(() => updateModSource(id, (s) => ({ ...s, enabled: false })));
        expect(screen.queryByRole('img')).toBeNull();
    });

    it('asks for frames only while a modulated step plays', () => {
        render(ring());
        act(() => void setModDepth(addModSource('lfo')!, { target: 'synthA', parameter: 'filterCutoff', depth: 0.25 }));
        expect(frames).toHaveLength(0);

        let value: number | null = 0.4;
        act(() => liveModulationStore.set({ read: () => value }));
        frame();
        expect(dot().style.visibility).toBe('visible');
        const at = dot().style.transform;
        value = 0.6;
        frame();
        expect(dot().style.transform).toBe(at); // every second frame draws
        frame();
        expect(dot().style.transform).not.toBe(at);
        expect(frames).toHaveLength(1);

        act(() => liveModulationStore.set(null));
        frame();
        expect(dot().style.visibility).toBe('hidden');
        expect(frames).toHaveLength(0);
    });
});
