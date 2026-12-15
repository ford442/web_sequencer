import { describe, expect, it, vi } from 'vitest';
import { createPlayRest303 } from '../playRest303';
import type { SynthParams } from '../../../../types';

function setup() {
    const manager = {
        isLead303Ready: () => true,
        isBass1Ready: () => true,
        isBass2Ready: () => true,
        applyLead303Params: vi.fn(),
        applyBass1Params: vi.fn(),
        restLead303: vi.fn(),
        restBass1: vi.fn(),
        restBass2: vi.fn(),
    };
    const playRest = createPlayRest303({ open303ManagerRef: { current: manager } } as unknown as Parameters<typeof createPlayRest303>[0]);
    return { playRest, manager };
}

const params = (waveform: string, pitch = 0) =>
    ({ waveform, pitch, filterCutoff: 4000, filterResonance: 10, filterMode: 0, decay: 0.2, volume: 0.8 }) as unknown as SynthParams;

describe('playRest303 (divergence 2)', () => {
    it('maps pitch and velocity as playSynth does; the note-off lands length steps on', () => {
        const { playRest, manager } = setup();
        playRest(params('303-saw'), 'G3', 2, 0.5, 0.125, 'partA', { velocity: 1 });
        expect(manager.applyLead303Params).toHaveBeenCalledTimes(1);
        expect(manager.restLead303).toHaveBeenCalledWith(55, 127, 2, 2.0625, false);
        playRest(params('303-sqr'), 'G3', 2, 1, 0.125, 'partB', { velocity: 0.8 });
        expect(manager.applyBass1Params.mock.calls[0][1]).toBe('sqr');
        expect(manager.restBass1).toHaveBeenCalledWith(55, 102, 2, 2.125, false);
        playRest(params('saw'), 'C2', 0, 0.5, 0.125, 'bass2');
        expect(manager.restBass2).toHaveBeenCalledWith(36, 102, 0, 0.0625, false);
    });

    it('passes a sliding rest\'s flag on (divergence 3)', () => {
        const { playRest, manager } = setup();
        playRest(params('303-saw'), 'G3', 2, 0.5, 0.125, 'partA', { velocity: 1 }, true);
        expect(manager.restLead303).toHaveBeenCalledWith(55, 127, 2, 2.0625, true);
        playRest(params('303-sqr'), 'G3', 2, 0.5, 0.125, 'partB', { velocity: 1 }, true);
        expect(manager.restBass1).toHaveBeenCalledWith(55, 127, 2, 2.0625, true);
        playRest(params('saw'), 'C2', 0, 0.5, 0.125, 'bass2', undefined, true);
        expect(manager.restBass2).toHaveBeenCalledWith(36, 102, 0, 0.0625, true);
    });

    it('a SYNTH A / B part that is not on a 303 waveform hears nothing', () => {
        const { playRest, manager } = setup();
        playRest(params('sawtooth'), 'G3', 0, 0.5, 0.125, 'partA');
        playRest(params('square'), 'G3', 0, 0.5, 0.125, 'partB');
        expect(manager.restLead303).not.toHaveBeenCalled();
        expect(manager.restBass1).not.toHaveBeenCalled();
        expect(manager.applyLead303Params).not.toHaveBeenCalled();
    });

    it('an unparsable pitch sends nothing', () => {
        const { playRest, manager } = setup();
        playRest(params('303-saw'), '', 0, 0.5, 0.125, 'partA');
        expect(manager.restLead303).not.toHaveBeenCalled();
    });
});
