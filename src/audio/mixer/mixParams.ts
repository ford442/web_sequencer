/**
 * The strip's automatable parameters (#1796): the lane names, their ranges,
 * and which mixer channel a lane target means. Lane values are 0–1; the live
 * scheduler and the offline renders convert them here, so both play the same
 * number.
 */

import type { AutomationTarget } from '@/types/automation';
import type { Eq4Settings, MixTrackKey, MixerStrip } from '@/types/song';
import { EQ4_RANGES, MIX_GAIN_DB_RANGE } from './model';

/** A strip setting that is one number. */
export type StripParam = 'gainDb' | 'pan' | 'reverbSend' | 'delaySend' | keyof Eq4Settings;

interface MixLaneSpec {
    param: StripParam;
    range: readonly [number, number];
    /** Frequencies and Qs run on a log scale. */
    log?: true;
}

const eq = (param: keyof Eq4Settings): MixLaneSpec =>
    (param.endsWith('Gain') ? { param, range: EQ4_RANGES[param] } : { param, range: EQ4_RANGES[param], log: true });

const MIX_LANES: Readonly<Record<string, MixLaneSpec>> = {
    mixGain: { param: 'gainDb', range: MIX_GAIN_DB_RANGE },
    mixPan: { param: 'pan', range: [-1, 1] },
    mixReverbSend: { param: 'reverbSend', range: [0, 1] },
    mixDelaySend: { param: 'delaySend', range: [0, 1] },
    mixLowFreq: eq('lowFreq'),
    mixLowGain: eq('lowGain'),
    mixLowMidFreq: eq('lowMidFreq'),
    mixLowMidGain: eq('lowMidGain'),
    mixLowMidQ: eq('lowMidQ'),
    mixHighMidFreq: eq('highMidFreq'),
    mixHighMidGain: eq('highMidGain'),
    mixHighMidQ: eq('highMidQ'),
    mixHighFreq: eq('highFreq'),
    mixHighGain: eq('highGain'),
};

/** Lane `parameter` names every mixer channel takes. */
export const MIX_LANE_PARAMS: readonly string[] = Object.keys(MIX_LANES);

/** The lane targets that are mixer channels; also the names of the rack's modules. */
export type MixLaneTargetName = Extract<AutomationTarget,
    'synthA' | 'synthB' | 'bass2' | 'kick' | 'snare' | 'closedHat' | 'openHat' | 'sampler'>;

const TARGET_TRACKS: Readonly<Partial<Record<AutomationTarget, MixTrackKey>> & Record<MixLaneTargetName, MixTrackKey>> = {
    synthA: 'partA',
    synthB: 'partB',
    bass2: 'bass2',
    kick: 'kick',
    snare: 'snare',
    closedHat: 'closedHat',
    openHat: 'openHat',
    sampler: 'sampler',
};

const TRACK_TARGETS = Object.fromEntries(
    Object.entries(TARGET_TRACKS).map(([target, track]) => [track, target]),
) as Partial<Record<MixTrackKey, MixLaneTargetName>>;

const PARAM_LANES = Object.fromEntries(
    Object.entries(MIX_LANES).map(([parameter, { param }]) => [param, parameter]),
) as Record<StripParam, string>;

const specOf = (parameter: string): MixLaneSpec | null =>
    (Object.prototype.hasOwnProperty.call(MIX_LANES, parameter) ? MIX_LANES[parameter] : null);

export function isMixLaneParam(parameter: string): boolean {
    return specOf(parameter) !== null;
}

/** The channel and strip setting a lane drives, or null when it is not a mixer lane. */
export function mixLaneTarget(target: AutomationTarget, parameter: string): { track: MixTrackKey; param: StripParam } | null {
    const track = TARGET_TRACKS[target];
    const spec = specOf(parameter);
    return track && spec ? { track, param: spec.param } : null;
}

/** The lane target of a channel, or null for an audio track, which has none yet. */
export function mixTargetOf(track: MixTrackKey): MixLaneTargetName | null {
    return TRACK_TARGETS[track] ?? null;
}

/** The lane `parameter` that drives a strip setting. */
export function mixLaneParamOf(param: StripParam): string {
    return PARAM_LANES[param];
}

/** A lane's 0–1 value in the parameter's own unit (dB, Hz, …). */
export function mixLaneValue(parameter: string, value: number): number {
    const spec = specOf(parameter);
    if (!spec) return value;
    const [min, max] = spec.range;
    const v = Math.min(1, Math.max(0, value));
    return spec.log ? min * Math.pow(max / min, v) : min + v * (max - min);
}

/** The inverse, for a lane recorded from a control. */
export function mixValueToLane(parameter: string, value: number): number {
    const spec = specOf(parameter);
    if (!spec) return value;
    const [min, max] = spec.range;
    const v = spec.log ? Math.log(value / min) / Math.log(max / min) : (value - min) / (max - min);
    return Math.min(1, Math.max(0, v));
}

/** One strip setting by name. */
export function stripValue(strip: MixerStrip, param: StripParam): number {
    return param in strip.eq ? strip.eq[param as keyof Eq4Settings] : strip[param as 'gainDb'];
}
