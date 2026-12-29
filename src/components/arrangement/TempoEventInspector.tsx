/** The selected tempo point or meter change, in numbers (#1828). */
import { memo, useState, type ReactNode } from 'react';
import type { MeterEvent, TempoEvent } from '@/types/song';
import { MAX_BPM, MIN_BPM, STEPS_PER_BEAT } from '@/arrangement/tempoMap';
import { removeMapEvent } from '@/arrangement/tempoMapEdit';
import { tempoMapStore } from '@/stores/tempoMapStore';
import { useValueStore } from '@/stores/valueStore';
import { METER_PRESETS } from '@/utils/songMeter';
import { changeMeterEvent, changeTempoEvent } from './tempoEvents';
import type { TimelineGrid } from './timelineGrid';

const FIELD = 'bg-zinc-900 border border-zinc-700 rounded px-1 py-0.5 text-cyan-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500';

/** A number that is set when the field is left or Enter is pressed: half a number is not a tempo. */
function NumberField({ label, value, min, max, step, onChange }: {
    label: string; value: number; min: number; max?: number; step: number; onChange: (value: number) => void;
}) {
    const [text, setText] = useState<string | null>(null);
    const done = () => {
        const next = Number(text);
        setText(null);
        if (text !== null && text.trim() !== '' && Number.isFinite(next)) onChange(Math.max(min, Math.min(max ?? Infinity, next)));
    };
    return (
        <label className="flex items-center gap-1">
            {label}
            <input
                type="number" min={min} max={max} step={step} className={`${FIELD} w-16`}
                value={text ?? value}
                onChange={(e) => setText(e.target.value)}
                onBlur={done}
                onKeyDown={(e) => { if (e.key === 'Enter') done(); }}
            />
        </label>
    );
}

function TempoFields({ event, grid }: { event: TempoEvent; grid: TimelineGrid }) {
    return (
        <>
            <span className="font-bold text-gray-200">TEMPO @ {grid.position(Math.round(event.beat * STEPS_PER_BEAT * 1000) / 1000)}</span>
            <NumberField label="BPM" value={event.bpm} min={MIN_BPM} max={MAX_BPM} step={0.1} onChange={(bpm) => changeTempoEvent(event, { bpm })} />
            <label className="flex items-center gap-1">
                THEN
                <select className={FIELD} value={event.curve} onChange={(e) => changeTempoEvent(event, { curve: e.target.value === 'ramp' ? 'ramp' : 'step' })}>
                    <option value="step">hold</option>
                    <option value="ramp">ramp to the next point</option>
                </select>
            </label>
        </>
    );
}

function MeterFields({ event }: { event: MeterEvent }) {
    const label = `${event.numerator}/${event.denominator}`;
    const meters = METER_PRESETS.map(([n, d]) => `${n}/${d}`);
    return (
        <>
            <span className="font-bold text-gray-200">TIME SIGNATURE</span>
            <NumberField label="FROM BAR" value={event.bar + 1} min={1} step={1} onChange={(bar) => changeMeterEvent(event, { bar: Math.round(bar) - 1 })} />
            <label className="flex items-center gap-1">
                METER
                <select
                    className={FIELD} value={label}
                    onChange={(e) => {
                        const [numerator, denominator] = e.target.value.split('/').map(Number);
                        changeMeterEvent(event, { numerator, denominator });
                    }}
                >
                    {(meters.includes(label) ? meters : [label, ...meters]).map((m) => <option key={m}>{m}</option>)}
                </select>
            </label>
        </>
    );
}

/** `children` when `id` is no event of the map (any more). */
export const TempoEventInspector = memo(function TempoEventInspector({ id, grid, buttonClass, children }: {
    id: string | null; grid: TimelineGrid; buttonClass: string; children: ReactNode;
}) {
    const map = useValueStore(tempoMapStore);
    const tempo = map?.tempo.find((e) => e.id === id);
    const meter = map?.meter.find((e) => e.id === id);
    if (!id || (!tempo && !meter)) return children;
    return (
        <>
            {tempo ? <TempoFields event={tempo} grid={grid} /> : meter && <MeterFields event={meter} />}
            <button
                type="button" onClick={() => tempoMapStore.set((prev) => removeMapEvent(prev, id))}
                className={`${buttonClass} text-red-400 border-red-900/60 bg-red-950/30 hover:bg-red-900/40`}
            >
                DELETE
            </button>
        </>
    );
});
