/**
 * One strip setting as a named slider. It shows and edits the song's value, or
 * the automation lane's while a lane holds the setting. Enter or a double
 * click puts it back to neutral.
 */

import { memo, useCallback, useSyncExternalStore } from 'react';
import { mixLaneParamOf, mixLaneValue, mixTargetOf, mixValueToLane } from '../../audio/mixer/mixParams';
import { automationStore } from '../../stores/automationStore';
import type { MixTrackKey } from '../../types/song';
import { knobAriaLabel, KNOB_AUTOMATION_DESCRIPTION } from '../KnobAutomationChrome';
import { neutralValue, sliderPosition, sliderValue, type MixControl } from './controls';
import { editMixLane, mixLaneOwner } from './laneOwner';

const subscribeAutomation = (listener: () => void) => automationStore.subscribe(listener);

export interface MixSliderProps {
    track: MixTrackKey;
    /** The channel's name, ahead of the control's. */
    channel: string;
    control: MixControl;
    /** The song's own setting. */
    value: number;
    onSongValue: (track: MixTrackKey, control: MixControl, value: number) => void;
    patternIndex: number;
    isCompact: boolean;
    disabled?: boolean;
    vertical?: boolean;
}

export const MixSlider = memo(function MixSlider({
    track, channel, control, value, onSongValue, patternIndex, isCompact, disabled = false, vertical = false,
}: MixSliderProps) {
    const target = mixTargetOf(track);
    const parameter = mixLaneParamOf(control.param);
    const owner = useCallback(
        () => (target ? mixLaneOwner(target, parameter, patternIndex) : null),
        [target, parameter, patternIndex],
    );
    const laneValue = useSyncExternalStore(subscribeAutomation, () => owner()?.value ?? null);
    const shown = laneValue === null ? value : mixLaneValue(parameter, laneValue);

    const edit = (next: number) => {
        const lane = owner();
        if (lane) editMixLane(lane, mixValueToLane(parameter, next));
        else onSongValue(track, control, next);
    };
    const reset = () => edit(neutralValue(control));

    const text = control.format(shown);
    const automated = laneValue !== null;
    const size = vertical
        ? `${isCompact ? 'w-11 h-44' : 'w-6 h-32'} touch-pan-x`
        : `${isCompact ? 'h-11' : 'h-4'} w-full touch-pan-y`;
    return (
        <label className={`flex flex-col min-w-0 ${vertical ? 'items-center' : ''}`}>
            <span className="flex w-full justify-between gap-1 font-mono text-[9px] leading-3 whitespace-nowrap" aria-hidden="true">
                <span className="text-gray-400">{control.label}</span>
                <span className={automated ? 'text-cyan-300' : 'text-gray-200'}>{text}</span>
            </span>
            <input
                type="range"
                min={control.min}
                max={control.max}
                step={control.step}
                value={sliderPosition(control, shown)}
                disabled={disabled}
                onChange={(e) => edit(sliderValue(control, Number(e.target.value)))}
                onDoubleClick={reset}
                onKeyDown={(e) => {
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    reset();
                }}
                aria-label={knobAriaLabel(`${channel} ${control.name}`, automated)}
                aria-valuetext={text}
                aria-orientation={vertical ? 'vertical' : 'horizontal'}
                aria-description={automated ? KNOB_AUTOMATION_DESCRIPTION : undefined}
                data-automated={automated || undefined}
                className={`${size} m-0 cursor-pointer disabled:cursor-not-allowed ${automated ? 'accent-cyan-300' : 'accent-purple-400'} rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500`}
                style={vertical ? { writingMode: 'vertical-lr', direction: 'rtl' } : undefined}
            />
        </label>
    );
});
