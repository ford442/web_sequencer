/** The song's modulators on an offline render's timeline (`LaneTimeline.modLayer`). */

import type { StepTiming } from '@/arrangement/stepTiming';
import type { SongModulation } from '@/types/modulation';
import type { TrackKey } from '@/types/pattern';
import type { LaneTimeline } from '../automation/laneResolver';
import { modBases, type ModBaseSources } from './bases';
import type { LevelCurve } from './envelope';
import { hasActiveModulation } from './model';
import { ModulationLayer } from './ModulationLayer';

export interface OfflineModulationInput extends ModBaseSources {
    modulation: SongModulation | null | undefined;
    timing: Pick<StepTiming, 'at' | 'span'>;
    stepsPerBar: number;
    /** Whether `track` has a note on the timeline's step `globalStep`. */
    noteOn: (track: TrackKey, globalStep: number) => boolean;
    /** Level of the strip each follower follows, by source id. A follower without one stays at rest. */
    levels?: ReadonlyMap<string, LevelCurve>;
}

/** `timeline` with the song's modulators over its lanes and locks; `timeline` itself when none moves anything. */
export function withModulation(timeline: LaneTimeline, input: OfflineModulationInput): LaneTimeline {
    const { modulation, timing, stepsPerBar, noteOn, levels } = input;
    if (!hasActiveModulation(modulation)) return timeline;
    const baseOf = modBases(input);
    return {
        ...timeline,
        modLayer: () => {
            const layer = new ModulationLayer({ level: (id, seconds) => levels?.get(id)?.(seconds) ?? 0 });
            return (entries, globalStep, step) => {
                layer.advance(modulation, {
                    pos: globalStep,
                    seconds: timing.at(globalStep),
                    length: timing.span(globalStep, 1),
                    stepsPerBar,
                    step,
                    noteOn: (track) => noteOn(track, globalStep),
                });
                return layer.apply(entries, baseOf);
            };
        },
    };
}
