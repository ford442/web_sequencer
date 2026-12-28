import { describe, expect, it, vi } from 'vitest';
import type { UnifiedAutomationLane } from '../../../types';
import { EMPTY_AUTOMATION_REPORT } from '../../offline/offlineLaneAutomation';
import { NEUTRAL_MIXER, withStrip } from '../model';
import { OfflineMixer, type OfflineMixerInput } from '../renderStrip';

/** What a strip does to the samples is measured in a real browser: tests/mixer-parity.spec.ts. */

const lane = (parameter: string, extra: Partial<UnifiedAutomationLane> = {}): UnifiedAutomationLane => ({
    id: parameter, target: 'kick', parameter, enabled: true, interpolation: 'step',
    points: [{ step: 0, value: 0.75 }], ...extra,
}) as UnifiedAutomationLane;

const mixer = (input: Partial<OfflineMixerInput> = {}) => new OfflineMixer({
    mixer: NEUTRAL_MIXER, lanes: [], timeline: { totalSteps: 16, stepCount: 16, songMode: false },
    timing: { at: (step) => step * 0.125 }, sampleRate: 48000, reverbType: 'plate', sends: true, ...input,
});

describe('OfflineMixer', () => {
    it('hands a neutral track back untouched, without rendering', async () => {
        const context = vi.fn();
        vi.stubGlobal('OfflineAudioContext', context);
        try {
            const buffer = {} as AudioBuffer;
            const song = withStrip(withStrip(NEUTRAL_MIXER, 'kick', { mute: true }), 'snare', { gainDb: -3 });
            expect(await mixer({ mixer: song }).apply('kick', buffer)).toBe(buffer);
            // A lane that is switched off changes nothing either.
            expect(await mixer({ lanes: [lane('mixGain', { enabled: false })] }).apply('kick', buffer)).toBe(buffer);
            expect(context).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
        expect(mixer().busBuffers()).toEqual([]);
    });

    it('reports its lanes as played', () => {
        const lanes = [lane('mixReverbSend'), lane('mixGain'), lane('decay')];
        expect(mixer({ lanes }).withLanes(EMPTY_AUTOMATION_REPORT)).toEqual({
            applied: ['kick.mixGain', 'kick.mixReverbSend'], notRendered: [],
        });
    });

    it('says a send lane is not in a render that has no returns', () => {
        const lanes = [lane('mixReverbSend'), lane('mixGain')];
        const dry = mixer({ lanes, sends: false }).withLanes(EMPTY_AUTOMATION_REPORT);
        expect(dry.applied).toEqual(['kick.mixGain']);
        expect(dry.notRendered).toEqual([{ lane: 'kick.mixReverbSend', reason: expect.stringContaining('master chain') as string }]);

        const wet = mixer({ lanes });
        expect(wet.withoutSends(wet.withLanes(EMPTY_AUTOMATION_REPORT))).toEqual(dry);
    });
});
