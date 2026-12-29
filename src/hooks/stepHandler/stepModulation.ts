/** The song's modulators on a transport step: the clock they run on, and what the step's notes play with. */

import { swungStep, type StepTiming } from '../../arrangement/stepTiming';
import type { AutomationScheduler } from '../../audio/automation/AutomationScheduler';
import { isLaneActive, resolveLaneValuesAtStep, type Open303LaneTarget } from '../../audio/automation/laneResolver';
import { modBases } from '../../audio/modulation/bases';
import { modKey } from '../../audio/modulation/model';
import { getMasterPcf } from '../../audio/pcf/masterPcf';
import { automationStore } from '../../stores/automationStore';
import { mixerStore } from '../../stores/mixerStore';
import type { AutomationTarget, Bass2Params, Pattern, SynthParams, TrackKey } from '../../types';
import { swingPercentToClock } from '../../utils/musicTheory';
import { transportGrid, type SongMeter } from '../../utils/songMeter';
import type { StepContext } from './stepContext';

/** Where the run is in seconds, summed over the steps played: tempo changes and swing move it as they come. */
export class RunSeconds {
    private last: { pos: number; end: number } | null = null;

    /** Seconds `pos` starts at. A jump (loop, seek, PLAY) begins again from `nominal`. */
    advance(pos: number, length: number, nominal: number): number {
        const start = this.last && pos === this.last.pos + 1 ? this.last.end : nominal;
        this.last = { pos, end: start + length };
        return start;
    }
}

export interface ModulatedStep {
    scheduler: AutomationScheduler | null;
    seconds: RunSeconds;
    /** Steps along the song, or since PLAY when a pattern plays. */
    pos: number;
    absStep: number;
    time: number;
    stepTime: number;
    songTiming: StepTiming | undefined;
    /** Seconds from the start of the song to `pos`. */
    nominalSeconds: number;
    meter: SongMeter;
    pattern: Pattern;
    trackStep: (track: TrackKey) => number;
    patches: Record<Open303LaneTarget, SynthParams | Bass2Params>;
}

/** What {@link modulatedValue} needs of the step; null when no modulator moves anything. */
export type StepModulation = Pick<AutomationScheduler, 'modulationBase'> & {
    layer: NonNullable<ReturnType<AutomationScheduler['beginStep']>>;
};

export function beginModulation(step: ModulatedStep): StepModulation | null {
    const { scheduler, pos, absStep, time, stepTime, songTiming, meter, pattern, trackStep, patches } = step;
    const swing = swingPercentToClock(meter.swing);
    const from = swungStep(0, absStep, swing);
    const to = swungStep(1, absStep + 1, swing);
    const length = songTiming ? songTiming.at(to) - songTiming.at(from) : (to - from) * stepTime;
    const seconds = step.seconds.advance(pos, length, step.nominalSeconds);
    if (!scheduler) return null;
    const noteOn = (track: TrackKey): boolean => {
        const at = trackStep(track);
        if (at < 0) return false;
        return track === 'sampler' ? pattern.sampler.some((bank) => !!bank?.steps[at]) : !!pattern[track].steps[at];
    };
    const knobs = modBases({ patch: (target) => patches[target], mixer: mixerStore.getSnapshot(), pcf: getMasterPcf()?.params ?? null });
    const layer = scheduler.beginStep({
        pos, seconds, length, time, noteOn, step: pos % Math.max(1, meter.stepCount), stepsPerBar: transportGrid(meter).stepsPerBar,
    }, knobs);
    return layer && { layer, modulationBase: (target, parameter, at) => scheduler.modulationBase(target, parameter, at) };
}

/**
 * What a note on this step plays a modulated parameter with: `locked`, else
 * its lane under any of its names, else the knob — and the modulation on it.
 * Undefined when nothing modulates it.
 */
export function modulatedValue(ctx: StepContext, target: AutomationTarget, parameter: string, locked: number | undefined): number | undefined {
    const { modulation, step, laneSongStep } = ctx;
    if (!modulation?.layer.moves(target, parameter)) return undefined;
    let base: number | null | undefined = locked;
    if (base === undefined) {
        const key = modKey(target, parameter);
        const { lanes, playbackEnabled } = automationStore.getState();
        const own = playbackEnabled
            ? (ctx.clipLayer ?? lanes).filter((lane) => modKey(lane.target, lane.parameter) === key && isLaneActive(lane, ctx.lanePatternIndex))
            : [];
        base = resolveLaneValuesAtStep(own, step, laneSongStep).at(-1)?.value ?? modulation.modulationBase(target, parameter, ctx.time);
    }
    return base === null ? undefined : modulation.layer.value(target, parameter, base);
}
