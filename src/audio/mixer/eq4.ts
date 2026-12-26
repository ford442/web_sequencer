/**
 * The four-band EQ (#1796): low shelf, two peaking bands, high shelf in
 * series. One builder for the patch bay's `eq4` node and the channel strips,
 * live and offline.
 */

import type { Eq4Settings } from '@/types/song';
import { normalizeEq4 } from './model';

type BandParam = 'frequency' | 'gain' | 'Q';

/** The biquad and AudioParam each setting drives, in signal order. */
const EQ4_PARAMS: Readonly<Record<keyof Eq4Settings, readonly [band: number, param: BandParam]>> = {
    lowFreq: [0, 'frequency'],
    lowGain: [0, 'gain'],
    lowMidFreq: [1, 'frequency'],
    lowMidGain: [1, 'gain'],
    lowMidQ: [1, 'Q'],
    highMidFreq: [2, 'frequency'],
    highMidGain: [2, 'gain'],
    highMidQ: [2, 'Q'],
    highFreq: [3, 'frequency'],
    highGain: [3, 'gain'],
};

const BAND_TYPES: readonly BiquadFilterType[] = ['lowshelf', 'peaking', 'peaking', 'highshelf'];

export interface Eq4Nodes {
    input: BiquadFilterNode;
    output: BiquadFilterNode;
    param(key: keyof Eq4Settings): AudioParam;
}

export function createEq4(context: BaseAudioContext, settings: Partial<Eq4Settings>): Eq4Nodes {
    const bands = BAND_TYPES.map((type) => {
        const band = context.createBiquadFilter();
        band.type = type;
        return band;
    });
    bands.slice(1).forEach((band, i) => bands[i].connect(band));
    const param = (key: keyof Eq4Settings): AudioParam => {
        const [band, name] = EQ4_PARAMS[key];
        return bands[band][name];
    };
    for (const [key, value] of Object.entries(normalizeEq4(settings)) as [keyof Eq4Settings, number][]) {
        param(key).value = value;
    }
    return { input: bands[0], output: bands[3], param };
}
