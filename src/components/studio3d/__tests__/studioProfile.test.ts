import { describe, expect, it } from 'vitest';
import { lowerDpr, raiseDpr, startDpr, studioContext, studioProfile } from '../studioProfile';

describe('studioProfile', () => {
    it('draws at the display resolution with real shadows on high, capped at 2x', () => {
        expect(studioProfile('high', 1.5)).toMatchObject({ minDpr: 1.5, maxDpr: 1.5, shadows: true });
        expect(studioProfile('high', 3)).toMatchObject({ minDpr: 2, maxDpr: 2 });
    });

    it('never goes over one canvas pixel per CSS pixel on low, and drops the shadow map', () => {
        expect(studioProfile('low', 3)).toMatchObject({ minDpr: 1, maxDpr: 1, shadows: false });
        expect(studioProfile('low', 0.8)).toMatchObject({ minDpr: 0.8, maxDpr: 0.8 });
    });
});

describe('studioContext', () => {
    it('takes the stored power preference, and antialiasing except on low', () => {
        expect(studioContext(studioProfile('auto', 1), 'low-power')).toEqual({ powerPreference: 'low-power', antialias: true });
        expect(studioContext(studioProfile('high', 1), 'high-performance')).toEqual({ powerPreference: 'high-performance', antialias: true });
        expect(studioContext(studioProfile('low', 1), 'low-power')).toEqual({ powerPreference: 'low-power', antialias: false });
    });
});

describe('auto resolution', () => {
    const profile = studioProfile('auto', 2);

    it('starts in the middle of its range', () => {
        expect(startDpr(profile)).toMatchObject({ dpr: 1.5, ceiling: 2 });
        expect(startDpr(studioProfile('auto', 1)).dpr).toBe(1);
        expect(startDpr(studioProfile('auto', 0.5)).dpr).toBe(0.5);
    });

    it('climbs to the display resolution and stops there', () => {
        let state = startDpr(profile);
        for (let i = 0; i < 5; i++) state = raiseDpr(state);
        expect(state.dpr).toBe(2);
        expect(raiseDpr(state)).toBe(state);
    });

    it('falls to the floor and stops there', () => {
        let state = startDpr(profile);
        for (let i = 0; i < 9; i++) state = lowerDpr(state, profile);
        expect(state.dpr).toBe(profile.minDpr);
        expect(lowerDpr(state, profile)).toBe(state);
    });

    it('does not go back to a resolution that was too slow', () => {
        const raised = raiseDpr(startDpr(profile));
        const settled = lowerDpr(raised, profile);
        expect(settled.dpr).toBe(1.5);
        expect(raiseDpr(settled)).toBe(settled);
    });

    it('may climb back after a slow spell it did not cause', () => {
        const lowered = lowerDpr(startDpr(profile), profile);
        expect(lowered.dpr).toBe(1.25);
        expect(raiseDpr(raiseDpr(lowered)).dpr).toBe(1.75);
    });
});
