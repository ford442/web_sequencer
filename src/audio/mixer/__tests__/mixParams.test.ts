import { describe, expect, it } from 'vitest';
import { MIX_LANE_PARAMS, isMixLaneParam, mixLaneTarget, mixLaneValue, mixValueToLane, stripValue } from '../mixParams';
import { DEFAULT_EQ4, NEUTRAL_STRIP } from '../model';

describe('mixer lanes', () => {
    it('name the channel and the setting', () => {
        expect(mixLaneTarget('synthA', 'mixGain')).toEqual({ track: 'partA', param: 'gainDb' });
        expect(mixLaneTarget('closedHat', 'mixHighGain')).toEqual({ track: 'closedHat', param: 'highGain' });
        expect(mixLaneTarget('master', 'mixGain')).toBeNull();
        expect(mixLaneTarget('synthA', 'volume')).toBeNull();
        expect(isMixLaneParam('toString')).toBe(false);
    });

    it('cover every number on a strip', () => {
        const params = new Set(MIX_LANE_PARAMS.map((name) => mixLaneTarget('kick', name)!.param));
        expect(params).toEqual(new Set(['gainDb', 'pan', 'reverbSend', 'delaySend', ...Object.keys(DEFAULT_EQ4)]));
        for (const param of params) expect(typeof stripValue(NEUTRAL_STRIP, param)).toBe('number');
    });

    it.each(MIX_LANE_PARAMS.map((name) => [name]))('%s converts both ways, clamped to its range', (name) => {
        for (const v of [0, 0.25, 0.5, 1]) expect(mixValueToLane(name, mixLaneValue(name, v))).toBeCloseTo(v, 9);
        expect(mixLaneValue(name, 2)).toBe(mixLaneValue(name, 1));
        expect(mixLaneValue(name, 0)).toBeLessThan(mixLaneValue(name, 1));
    });

    it('put 0 dB of an EQ band and centre pan at the middle', () => {
        expect(mixLaneValue('mixLowGain', 0.5)).toBe(0);
        expect(mixLaneValue('mixPan', 0.5)).toBe(0);
    });
});
