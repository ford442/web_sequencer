/** One modulator of the MOD panel: its settings, ASSIGN, and what it moves. */

import { memo, useId } from 'react';
import {
    FOLLOWER_GAIN_RANGE, FOLLOWER_TIME_RANGE_MS, LFO_DIVISIONS, LFO_RATE_RANGE, LFO_RESETS, LFO_SHAPES, MAX_MOD_DESTINATIONS,
    modKey, modulatableParams,
} from '../../audio/modulation/model';
import { TRACK_KEYS } from '../../constants/song';
import { modAssignStore } from '../../sequencer/modAssign';
import { TRACK_INSTRUMENT } from '../../sequencer/paramLocks/knobScale';
import { removeModDestination, removeModSource, setModDepth, updateModSource } from '../../stores/modulationStore';
import type { AutomationTarget, FollowerSource, LfoSource, ModSource, RandomSource, TrackKey } from '../../types';
import { paramLabel, targetLabel } from '../../utils/paramLabels';
import { DrawableLFO } from '../DrawableLFO';
import { depthText, RESET_LABELS, SHAPE_LABELS } from './labels';

const DESTINATIONS = modulatableParams().filter(({ parameters }) => parameters.length > 0);
const trackLabel = (track: TrackKey) => targetLabel(TRACK_INSTRUMENT[track]);
const asDestination = (value: string) => {
    const at = value.indexOf(':');
    return { target: value.slice(0, at) as AutomationTarget, parameter: value.slice(at + 1) };
};

interface FieldProps { name: string; label: string; isCompact: boolean }

const CAPTION = 'font-mono text-[9px] leading-3 text-gray-400 whitespace-nowrap';
const FOCUS = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500';

function Choice<T extends string>({ name, label, isCompact, value, options, text, onChange }: FieldProps & {
    value: T; options: readonly T[]; text: (option: T) => string; onChange: (value: T) => void;
}) {
    return (
        <label className="flex flex-col gap-0.5">
            <span className={CAPTION} aria-hidden="true">{label}</span>
            <select value={value} aria-label={`${name} ${label.toLowerCase()}`} onChange={(e) => onChange(e.target.value as T)}
                className={`${isCompact ? 'min-h-11' : 'h-6'} px-1 rounded border border-zinc-700 bg-zinc-900 text-[11px] text-gray-200 ${FOCUS}`}>
                {options.map((option) => <option key={option} value={option}>{text(option)}</option>)}
            </select>
        </label>
    );
}

/** A slider; `log` spreads a range of ratios evenly over it. */
function Amount({ name, label, isCompact, value, range: [min, max], log = false, text, onChange }: FieldProps & {
    value: number; range: readonly [number, number]; log?: boolean; text: string; onChange: (value: number) => void;
}) {
    const position = log ? Math.log(value / min) / Math.log(max / min) : (value - min) / (max - min);
    const valueAt = (p: number) => Number((log ? min * (max / min) ** p : min + p * (max - min)).toPrecision(3));
    return (
        <label className="flex flex-col gap-0.5 w-24">
            <span className={`flex justify-between gap-1 ${CAPTION}`} aria-hidden="true"><span>{label}</span><span className="text-gray-200">{text}</span></span>
            <input type="range" min={0} max={1} step={0.005} value={position} onChange={(e) => onChange(valueAt(Number(e.target.value)))}
                aria-label={`${name} ${label.toLowerCase()}`} aria-valuetext={text}
                className={`${isCompact ? 'h-11' : 'h-6'} m-0 w-full touch-pan-y cursor-pointer accent-pink-400 rounded ${FOCUS}`} />
        </label>
    );
}

interface RowProps {
    source: ModSource;
    name: string;
    isCompact: boolean;
    button: string;
    idle: string;
}

export const ModSourceRow = memo(function ModSourceRow({ source, name, isCompact, button, idle }: RowProps) {
    const { id, enabled, destinations } = source;
    const titleId = useId();
    const isFull = destinations.length >= MAX_MOD_DESTINATIONS;
    const taken = new Set(destinations.map((d) => modKey(d.target, d.parameter)));
    return (
        <div role="group" aria-labelledby={titleId} className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-2 border-b border-zinc-800">
            <div className="flex items-center gap-2 pt-1">
                <button type="button" aria-pressed={enabled} aria-label={`${name} on`} title={enabled ? 'Switch it off' : 'Switch it on'}
                    onClick={() => updateModSource(id, (s) => ({ ...s, enabled: !enabled }))}
                    className={`${button} ${enabled ? 'bg-pink-900/60 text-pink-200 border-pink-500' : idle}`}>{enabled ? 'ON' : 'OFF'}</button>
                <span id={titleId} className={`w-24 font-mono text-[11px] font-bold ${enabled ? 'text-pink-300' : 'text-gray-500'}`}>{name}</span>
            </div>
            <div className="flex flex-wrap items-start gap-3">
                {source.kind === 'lfo' && <LfoFields source={source} name={name} isCompact={isCompact} button={button} idle={idle} />}
                {source.kind === 'follower' && <FollowerFields source={source} name={name} isCompact={isCompact} />}
                {source.kind === 'random' && <RandomFields source={source} name={name} isCompact={isCompact} />}
            </div>
            <div className="flex flex-wrap items-start gap-3 flex-1 min-w-[16rem]">
                <button type="button" onClick={() => modAssignStore.set({ sourceId: id })}
                    aria-label={`Assign ${name}`} title="Then turn a knob: how far you turn it is how far this moves it"
                    className={`${button} mt-1 bg-pink-700 text-white border-pink-400 hover:bg-pink-600`}>ASSIGN</button>
                {destinations.map((destination) => {
                    const { target, parameter, depth } = destination;
                    const label = `${targetLabel(target)} ${paramLabel(parameter)}`;
                    return (
                        <div key={modKey(target, parameter)} className="flex items-end gap-1" data-testid={`mod-destination-${target}-${parameter}`}>
                            <label className="flex flex-col gap-0.5 min-w-32">
                                <span className={`flex justify-between gap-2 ${CAPTION}`} aria-hidden="true"><span>{label}</span><span className="text-pink-200">{depthText(depth)}</span></span>
                                <input type="range" min={-100} max={100} step={1} value={Math.round(depth * 100)}
                                    onChange={(e) => setModDepth(id, { target, parameter, depth: Number(e.target.value) / 100 })}
                                    onDoubleClick={() => setModDepth(id, { target, parameter, depth: 0 })}
                                    aria-label={`${name} depth on ${label}`} aria-valuetext={depthText(depth)}
                                    className={`${isCompact ? 'h-11' : 'h-6'} m-0 w-full touch-pan-y cursor-pointer accent-pink-400 rounded ${FOCUS}`} />
                            </label>
                            <button type="button" onClick={() => removeModDestination(id, destination)} aria-label={`Remove ${label} from ${name}`}
                                className={`${button} ${idle}`}>×</button>
                        </div>
                    );
                })}
                {!isFull && (
                    <label className="flex flex-col gap-0.5">
                        <span className={CAPTION} aria-hidden="true">ADD</span>
                        <select value="" aria-label={`Add a destination to ${name}`}
                            onChange={(e) => setModDepth(id, { ...asDestination(e.target.value), depth: 0.25 })}
                            className={`${isCompact ? 'min-h-11' : 'h-6'} px-1 max-w-36 rounded border border-zinc-700 bg-zinc-900 text-[11px] text-gray-400 ${FOCUS}`}>
                            <option value="" disabled>Parameter…</option>
                            {DESTINATIONS.map(({ target, parameters }) => (
                                <optgroup key={target} label={targetLabel(target)}>
                                    {parameters.filter((parameter) => !taken.has(modKey(target, parameter))).map((parameter) => (
                                        <option key={parameter} value={`${target}:${parameter}`}>{paramLabel(parameter)}</option>
                                    ))}
                                </optgroup>
                            ))}
                        </select>
                    </label>
                )}
            </div>
            <button type="button" onClick={() => removeModSource(id)} aria-label={`Delete ${name}`} title="Delete this modulator" className={`${button} mt-1 ${idle}`}>✕</button>
        </div>
    );
});

type FieldsProps<S> = { source: S; name: string; isCompact: boolean };

function LfoFields({ source, name, isCompact, button, idle }: FieldsProps<LfoSource> & Pick<RowProps, 'button' | 'idle'>) {
    const set = (change: Partial<LfoSource>) => updateModSource(source.id, (s) => (s.kind === 'lfo' ? { ...s, ...change } : s));
    const field = { name, isCompact };
    return (
        <>
            <Choice {...field} label="SHAPE" value={source.shape} options={LFO_SHAPES} text={(s) => SHAPE_LABELS[s]} onChange={(shape) => set({ shape })} />
            {source.shape === 'custom' && (
                <DrawableLFO label={`${name} shape`} color="#f472b6" value={source.customLfoShape} onChange={(customLfoShape) => set({ customLfoShape })} />
            )}
            <button type="button" aria-pressed={source.sync} aria-label={`${name} sync to tempo`} onClick={() => set({ sync: !source.sync })}
                className={`${button} mt-3 ${source.sync ? 'bg-cyan-900/50 text-cyan-300 border-cyan-600' : idle}`}>SYNC</button>
            {source.sync
                ? <Choice {...field} label="RATE" value={source.division} options={LFO_DIVISIONS} text={(d) => d} onChange={(division) => set({ division })} />
                : <Amount {...field} label="RATE" value={source.rateHz} range={LFO_RATE_RANGE} log text={`${source.rateHz} Hz`} onChange={(rateHz) => set({ rateHz })} />}
            <Amount {...field} label="PHASE" value={source.phase} range={[0, 1]} text={`${Math.round(source.phase * 360)}°`} onChange={(phase) => set({ phase })} />
            <Choice {...field} label="RESTART" value={source.reset} options={LFO_RESETS} text={(r) => RESET_LABELS[r]} onChange={(reset) => set({ reset })} />
            {source.reset === 'note' && (
                <Choice {...field} label="TRACK" value={source.resetTrack} options={TRACK_KEYS} text={trackLabel} onChange={(resetTrack) => set({ resetTrack })} />
            )}
        </>
    );
}

function FollowerFields({ source, name, isCompact }: FieldsProps<FollowerSource>) {
    const set = (change: Partial<FollowerSource>) => updateModSource(source.id, (s) => (s.kind === 'follower' ? { ...s, ...change } : s));
    const field = { name, isCompact };
    return (
        <>
            <Choice {...field} label="TRACK" value={source.track} options={TRACK_KEYS} text={trackLabel} onChange={(track) => set({ track })} />
            <Amount {...field} label="GAIN" value={source.gain} range={FOLLOWER_GAIN_RANGE} text={`×${source.gain}`} onChange={(gain) => set({ gain })} />
            <Amount {...field} label="ATTACK" value={source.attackMs} range={FOLLOWER_TIME_RANGE_MS} log text={`${source.attackMs} ms`} onChange={(attackMs) => set({ attackMs })} />
            <Amount {...field} label="RELEASE" value={source.releaseMs} range={FOLLOWER_TIME_RANGE_MS} log text={`${source.releaseMs} ms`} onChange={(releaseMs) => set({ releaseMs })} />
        </>
    );
}

function RandomFields({ source, name, isCompact }: FieldsProps<RandomSource>) {
    return (
        <Amount name={name} isCompact={isCompact} label="SMOOTH" value={source.smooth} range={[0, 1]} text={`${Math.round(source.smooth * 100)}%`}
            onChange={(smooth) => updateModSource(source.id, (s) => (s.kind === 'random' ? { ...s, smooth } : s))} />
    );
}
