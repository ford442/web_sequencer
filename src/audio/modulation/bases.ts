/** Where the knobs stand, as lane values: the base a modulator moves a parameter from when no lane or lock plays it. */

import type { AutomationTarget } from '@/types/automation';
import type { SongMixer } from '@/types/song';
import type { Bass2Params, SynthParams } from '@/types/synth';
import { isOpen303LaneTarget, open303ParamForLane, type Open303LaneTarget } from '../automation/laneResolver';
import { patchLaneValue } from '../automation/lockLanes';
import { mixLaneTarget, mixValueToLane, stripValue } from '../mixer/mixParams';
import type { ModBase } from './ModulationLayer';

/** The master PCF's own knobs, 0–127 (`PcfEffect.params`). */
interface PcfKnobPositions {
    cutoff: number;
    resonance: number;
    envAmount: number;
}

export interface ModBaseSources {
    patch: (target: Open303LaneTarget) => SynthParams | Bass2Params | undefined;
    mixer: SongMixer;
    pcf: PcfKnobPositions | null;
}

const PCF_KNOBS: Readonly<Record<string, keyof PcfKnobPositions>> = {
    pcfCutoff: 'cutoff', pcfResonance: 'resonance', pcfEnvAmount: 'envAmount',
};

export function modBases({ patch, mixer, pcf }: ModBaseSources): ModBase {
    return (target: AutomationTarget, parameter: string) => {
        const mix = mixLaneTarget(target, parameter);
        if (mix) return mixValueToLane(parameter, stripValue(mixer[mix.track], mix.param));
        if (target === 'master') {
            const knob = Object.hasOwn(PCF_KNOBS, parameter) ? PCF_KNOBS[parameter] : undefined;
            return pcf && knob ? pcf[knob] / 127 : null;
        }
        if (!isOpen303LaneTarget(target)) return null;
        const params = patch(target);
        return params ? patchLaneValue(target, open303ParamForLane(parameter) ?? parameter, params) : null;
    };
}
