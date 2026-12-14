import { describe, expect, it, vi } from 'vitest';
import { Open303Oscillator } from '../Open303Oscillator';
import { OPENRB338_REST_ARG, OPENRB338_SLIDING_REST_ARG } from '../../audio-worklets/openrb338';

/**
 * Divergence 2: a ReBirth rest step leaves the main thread only for the
 * openrb-338 voice. Every other voice, the JS fallback and a voice that is
 * not up yet send nothing (a native 303 would play a rest as a note).
 */
function oscillator(model: string, state: { ready?: boolean; fallback?: boolean; worklet?: boolean } = {}) {
    const osc = new Open303Oscillator();
    const internals = osc as unknown as {
        events: { noteOn: (...a: unknown[]) => boolean; noteOff: (...a: unknown[]) => boolean };
        workletNode: unknown;
        model303: string;
    };
    const noteOn = vi.spyOn(internals.events, 'noteOn').mockReturnValue(true);
    const noteOff = vi.spyOn(internals.events, 'noteOff').mockReturnValue(true);
    internals.model303 = model;
    internals.workletNode = state.worklet === false ? null : {};
    osc.isReady = state.ready ?? true;
    osc.isFallback = state.fallback ?? false;
    return { osc, noteOn, noteOff };
}

describe('Open303Oscillator.rest', () => {
    it('on an openrb voice: a rest-tagged note-on and its note-off', () => {
        const { osc, noteOn, noteOff } = oscillator('openrb338-2.0');
        expect(osc.rest(43, 102, 1.0, 1.0625)).toBe(true);
        expect(noteOn).toHaveBeenCalledWith(43, 102, 1.0, OPENRB338_REST_ARG);
        expect(noteOff).toHaveBeenCalledWith(43, 1.0625, OPENRB338_REST_ARG);
    });

    it('a sliding rest (divergence 3) tags both with the sliding-rest arg', () => {
        const { osc, noteOn, noteOff } = oscillator('openrb338-vintage');
        expect(osc.rest(43, 102, 1.0, 1.0625, true)).toBe(true);
        expect(noteOn).toHaveBeenCalledWith(43, 102, 1.0, OPENRB338_SLIDING_REST_ARG);
        expect(noteOff).toHaveBeenCalledWith(43, 1.0625, OPENRB338_SLIDING_REST_ARG);
    });

    it.each([
        ['stock-open303', {}],
        ['jc303', {}],
        ['openrb338-vintage', { fallback: true }],
        ['openrb338-vintage', { ready: false }],
        ['openrb338-vintage', { worklet: false }],
    ] as const)('%s %o: nothing is sent', (model, state) => {
        const { osc, noteOn, noteOff } = oscillator(model, state);
        expect(osc.rest(43, 102, 1.0, 1.0625)).toBe(false);
        expect(noteOn).not.toHaveBeenCalled();
        expect(noteOff).not.toHaveBeenCalled();
    });
});
