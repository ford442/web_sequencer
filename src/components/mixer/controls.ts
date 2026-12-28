/** The controls of a strip: names, ranges, steps and readouts. */

import { DEFAULT_EQ4, EQ_GAIN_DB_RANGE, MIX_GAIN_DB_RANGE, NEUTRAL_STRIP, type MixerStripPatch } from '../../audio/mixer/model';
import { mixLaneParamOf, mixLaneValue, mixValueToLane, stripValue, type StripParam } from '../../audio/mixer/mixParams';
import type { MixTrackKey } from '../../types/song';

export interface MixControl {
    param: StripParam;
    /** On the strip. */
    label: string;
    /** For assistive tech, after the channel's name. */
    name: string;
    /** Slider units: the setting's own, or 0–1 along a log scale. */
    min: number;
    max: number;
    step: number;
    log?: true;
    format: (value: number) => string;
}

const dB = (value: number) => `${value > 0 ? '+' : ''}${Math.round(value * 10) / 10} dB`;
const percent = (value: number) => `${Math.round(value * 100)}%`;
const hz = (value: number) => (value >= 1000 ? `${Number((value / 1000).toPrecision(3))} kHz` : `${Math.round(value)} Hz`);
const pan = (value: number) => (Math.round(value * 100) === 0 ? 'C' : `${Math.round(Math.abs(value) * 100)}${value < 0 ? 'L' : 'R'}`);

export const FADER: MixControl = {
    param: 'gainDb', label: 'LEVEL', name: 'fader', min: MIX_GAIN_DB_RANGE[0], max: MIX_GAIN_DB_RANGE[1], step: 0.5,
    format: (value) => (value <= MIX_GAIN_DB_RANGE[0] ? 'Off' : dB(value)),
};
export const PAN: MixControl = { param: 'pan', label: 'PAN', name: 'pan', min: -1, max: 1, step: 0.01, format: pan };
export const SENDS: readonly MixControl[] = [
    { param: 'reverbSend', label: 'REVERB', name: 'reverb send', min: 0, max: 1, step: 0.01, format: percent },
    { param: 'delaySend', label: 'DELAY', name: 'delay send', min: 0, max: 1, step: 0.01, format: percent },
];

const gain = (param: StripParam, label: string, name: string): MixControl =>
    ({ param, label, name: `${name} gain`, min: EQ_GAIN_DB_RANGE[0], max: EQ_GAIN_DB_RANGE[1], step: 0.5, format: dB });
const freq = (param: StripParam, name: string): MixControl =>
    ({ param, label: 'FREQ', name: `${name} frequency`, min: 0, max: 1, step: 0.005, log: true, format: hz });
const q = (param: StripParam, name: string): MixControl =>
    ({ param, label: 'Q', name: `${name} Q`, min: 0, max: 1, step: 0.01, log: true, format: (value) => String(Number(value.toPrecision(2))) });

/** High to low, as on a desk. */
export const EQ_BANDS: readonly (readonly MixControl[])[] = [
    [gain('highGain', 'HIGH', 'high shelf'), freq('highFreq', 'high shelf')],
    [gain('highMidGain', 'HI MID', 'high mid'), freq('highMidFreq', 'high mid'), q('highMidQ', 'high mid')],
    [gain('lowMidGain', 'LO MID', 'low mid'), freq('lowMidFreq', 'low mid'), q('lowMidQ', 'low mid')],
    [gain('lowGain', 'LOW', 'low shelf'), freq('lowFreq', 'low shelf')],
];

/** Where the slider stands for `value`. */
export function sliderPosition({ param, log }: MixControl, value: number): number {
    return log ? mixValueToLane(mixLaneParamOf(param), value) : value;
}

/** The setting a slider position means, without float dust: 0 dB has to be exactly 0 for a strip to be neutral. */
export function sliderValue({ param, log }: MixControl, position: number): number {
    return log
        ? Number(mixLaneValue(mixLaneParamOf(param), position).toPrecision(3))
        : Math.round(position * 100) / 100;
}

export const neutralValue = ({ param }: MixControl): number => stripValue(NEUTRAL_STRIP, param);

export function stripPatch(param: StripParam, value: number): MixerStripPatch {
    return param in DEFAULT_EQ4 ? { eq: { [param]: value } } : { [param]: value };
}

const CHANNEL_NAMES: Readonly<Record<string, string>> = {
    partA: 'Synth A',
    partB: 'Synth B',
    bass2: 'Bass 2',
    kick: 'Kick',
    snare: 'Snare',
    closedHat: 'Closed hat',
    openHat: 'Open hat',
    sampler: 'Sampler',
};

export const channelName = (track: MixTrackKey): string => CHANNEL_NAMES[track] ?? track.replace(/^audio-/, 'Audio ');
