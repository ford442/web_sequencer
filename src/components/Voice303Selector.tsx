import React, { memo, useSyncExternalStore } from 'react';
import type { TB303ModelId } from '../types';
import {
    getAvailableTB303Models,
    isLiveHighFidModel,
    isOfflineOnlyTB303Model,
    isTB303ModelModuleBundled,
    resolveHighFidModelSelection,
    tb303ModelFamily,
} from '../engines/TB303Models';
import {
    OPENRB338_V2_MODEL_ID,
    OPENRB338_VINTAGE_MODEL_ID,
    isOpenrb338ModuleBundled,
    openrb338ModeForModel,
} from '../audio-worklets/openrb338';
import { getBrowserCapabilities } from '../utils/engineTelemetry';
import { getOpenrb338RuntimeFailure, subscribeOpenrb338Status } from '../engines/openrb338Status';
import type { HighFidCoefficients } from '../audio-worklets/liveHighFidCoefficients';
import { DEFAULT_LIVE_AB_MIX, type LiveAbSettings } from '../engines/LiveHighFidAbPair';
import { usesHighFidCoefficients } from '../engines/tb303VoiceExtra';
import { HelpIconButton, HelpTip } from './help/HelpTip';
import { HighFidCoefficientControls, LiveAbControls } from './LiveHighFidControls';

interface Voice303SelectorProps {
    /** Currently active 303 voice/model for this track. */
    model: TB303ModelId;
    /** Called when the user selects a different voice. */
    onChange: (model: TB303ModelId) => void;
    /** Accent colour matching the rack module (default: 'pink'). */
    accentColor?: 'pink' | 'cyan';
    /**
     * Include offline-only high-fid voices (default true — Phase-4).
     * Pass false for realtime-only surfaces.
     */
    includeOfflineOnly?: boolean;
    /** Override WebGPU probe (tests). Defaults to getBrowserCapabilities().webgpu. */
    gpuAvailable?: boolean;
    /** Live A/B request (Phase L2). The controls show only on `live-highfid`. */
    liveAb?: LiveAbSettings;
    onLiveAbChange?: (ab: LiveAbSettings) => void;
    /** Song-stored diode-ladder coefficients (Phase L3); undefined = canonical. */
    highFidCoefficients?: HighFidCoefficients;
    onHighFidCoefficientsChange?: (coefficients: HighFidCoefficients | undefined) => void;
}

/**
 * "303 Voice" selector for TB-303 tracks (SYNTH A, SYNTH B and BASS 2).
 *
 * Successor of the two-way Engine303Selector: the list is populated
 * dynamically from the TB303_MODELS registry (src/engines/TB303Models.ts),
 * so new voices added to the C++ registry + TS mirror appear here without
 * touching this component. Each track picks its voice independently.
 *
 * Offline high-fid voices (highfid-cpu / gpu-highfid) are listed with an
 * OFFLINE badge; selecting GPU without WebGPU reports a CPU fallback via
 * resolveHighFidModelSelection while still persisting the requested id.
 */
export const Voice303Selector: React.FC<Voice303SelectorProps> = memo(({
    model,
    onChange,
    accentColor = 'pink',
    includeOfflineOnly = true,
    gpuAvailable: gpuAvailableProp,
    liveAb,
    onLiveAbChange,
    highFidCoefficients,
    onHighFidCoefficientsChange,
}) => {
    const models = getAvailableTB303Models({ includeOfflineOnly });
    // A runtime load failure (fetch / compile / ABI) flips the openrb voices back to the stub state.
    const openrbFailure = useSyncExternalStore(subscribeOpenrb338Status, getOpenrb338RuntimeFailure);
    const moduleNote = !isOpenrb338ModuleBundled()
        ? 'module not bundled in this build'
        : `module failed to load: ${openrbFailure ?? 'unknown error'}`;
    const activeFamily = tb303ModelFamily(model);
    const gpuAvailable = gpuAvailableProp ?? getBrowserCapabilities().webgpu;

    const selectionHint = isOfflineOnlyTB303Model(model)
        ? resolveHighFidModelSelection(model, undefined, {
            gpuAvailable,
            report: false,
          })
        : null;

    // Themed by engine family (open303 = emerald, jc303 = teal, highfid = amber, openrb338 = rose).
    const openActive = 'bg-gradient-to-b from-emerald-500 to-emerald-600 text-white border-emerald-400 shadow-[0_0_12px_rgba(16,185,129,0.5),inset_0_1px_0_rgba(255,255,255,0.2)]';
    const jcActive = 'bg-gradient-to-b from-teal-500 to-teal-600 text-white border-teal-400 shadow-[0_0_12px_rgba(20,184,166,0.5),inset_0_1px_0_rgba(255,255,255,0.2)]';
    const highfidActive = 'bg-gradient-to-b from-amber-500 to-amber-700 text-white border-amber-400 shadow-[0_0_12px_rgba(245,158,11,0.45),inset_0_1px_0_rgba(255,255,255,0.2)]';
    const openrbActive = 'bg-gradient-to-b from-rose-500 to-rose-700 text-white border-rose-400 shadow-[0_0_12px_rgba(244,63,94,0.45),inset_0_1px_0_rgba(255,255,255,0.2)]';
    const inactiveStyle = 'bg-gradient-to-b from-zinc-800 to-zinc-900 text-zinc-400 border-zinc-700 hover:text-zinc-200 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]';

    const badgeColorStyle = accentColor === 'cyan'
        ? 'bg-cyan-950/90 text-cyan-300 border-cyan-500/60'
        : 'bg-pink-950/90 text-pink-300 border-pink-500/60';

    const labelColorStyle = accentColor === 'cyan'
        ? 'text-cyan-400/70'
        : 'text-pink-400/70';

    const borderColorStyle = accentColor === 'cyan'
        ? 'border-cyan-500/20'
        : 'border-pink-500/20';

    const familyBadgeLabel =
        activeFamily === 'jc303'
            ? 'JC303'
            : activeFamily === 'highfid'
              ? 'HIFID'
              : activeFamily === 'openrb338'
                ? 'OPENRB'
                : 'OPEN303';
    const moduleMissing = !isTB303ModelModuleBundled(model);
    const liveHighFidActive = isLiveHighFidModel(model);
    const familyBadgeAria =
        activeFamily === 'jc303'
            ? 'JC303 engine family active'
            : activeFamily === 'highfid'
              ? liveHighFidActive
                  ? 'High-fidelity live engine family active'
                  : 'High-fidelity offline engine family active'
              : activeFamily === 'openrb338'
                ? 'openrb-338 engine family active'
                : 'Open303 engine family active';
    const familyBadgeTitle =
        activeFamily === 'jc303'
            ? 'Active engine family: authentic rosic::Open303 (jc303)'
            : activeFamily === 'highfid'
              ? liveHighFidActive
                  ? 'Active engine family: live high-fidelity diode ladder (realtime AudioWorklet)'
                  : 'Active engine family: offline high-fidelity (freeze / export / multisample)'
              : activeFamily === 'openrb338'
                ? 'Active engine family: openrb-338 bit-exact ReBirth 2.01 TB-303 (GPL-3.0-only, optional module)'
                : 'Active engine family: custom Open303';

    const handleSelect = (id: TB303ModelId) => {
        if (isOfflineOnlyTB303Model(id)) {
            resolveHighFidModelSelection(id, undefined, {
                gpuAvailable,
                report: true,
                subsystem: 'voice303-selector',
            });
        }
        onChange(id);
    };

    return (
        <HelpTip topicId="engine-303-switch" showOnFirstUse position="right" className="w-full">
        <div
            className={`flex flex-col gap-1 p-2 rounded-lg bg-zinc-950/80 border ${borderColorStyle} w-full`}
            role="group"
            aria-label="303 voice selection"
        >
            {/* Row: "303 Voice" label + active-family badge */}
            <div className="flex items-center justify-between gap-1">
                <span className={`text-[8px] font-mono uppercase tracking-wider ${labelColorStyle}`}>
                    303 Voice
                </span>
                <div className="flex items-center gap-1">
                    <span
                        className={`text-[7px] font-bold uppercase tracking-widest px-1.5 py-0.5 rounded-full border ${badgeColorStyle}`}
                        title={familyBadgeTitle}
                        aria-label={familyBadgeAria}
                    >
                        {familyBadgeLabel}
                    </span>
                    {!gpuAvailable && includeOfflineOnly && (
                        <span
                            className="text-[7px] font-bold uppercase tracking-widest px-1.5 py-0.5 rounded-full border bg-zinc-900 text-amber-300 border-amber-500/50"
                            title="WebGPU unavailable — GPU High-Fidelity falls back to High-Fidelity CPU for offline render"
                            aria-label="WebGPU unavailable; GPU high-fidelity will fall back to CPU"
                        >
                            No GPU
                        </span>
                    )}
                    <HelpIconButton topicId="engine-303-switch" />
                </div>
            </div>

            <div data-voice-list className="flex flex-col gap-1">
            {models.map((m) => {
                const isActive = m.id === model;
                const activeClass =
                    m.family === 'jc303'
                        ? jcActive
                        : m.family === 'highfid'
                          ? highfidActive
                          : m.family === 'openrb338'
                            ? openrbActive
                            : openActive;
                const isLive = isLiveHighFidModel(m.id);
                const bundled = isTB303ModelModuleBundled(m.id);
                const tooltip = m.offlineOnly
                    ? `${m.description} (offline only – best for freeze / export / multisample)`
                    : isLive
                      ? `${m.description} (live diode ladder – auto-degrades to Stock Open303 over budget)`
                      : !bundled
                        ? `${m.description} (${moduleNote} – plays Stock Open303; the song keeps this voice)`
                        : m.description;
                return (
                    <button
                        type="button"
                        key={m.id}
                        onClick={() => handleSelect(m.id)}
                        title={tooltip}
                        aria-pressed={isActive}
                        aria-label={`Select ${m.label} voice`}
                        className={`px-3 py-1.5 text-[9px] font-bold rounded-md transition-all border focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 flex items-center justify-between gap-2 ${
                            isActive ? activeClass : inactiveStyle
                        }`}
                    >
                        <span className="text-left leading-tight">{m.label}</span>
                        {m.offlineOnly && (
                            <span
                                className={`shrink-0 text-[7px] font-bold uppercase tracking-wider px-1 py-0.5 rounded border ${
                                    isActive
                                        ? 'bg-black/25 border-white/30 text-white'
                                        : 'bg-amber-950/80 border-amber-600/50 text-amber-300'
                                }`}
                            >
                                Offline
                            </span>
                        )}
                        {m.license && (
                            <span
                                className={`shrink-0 text-[7px] font-bold uppercase tracking-wider px-1 py-0.5 rounded border ${
                                    isActive
                                        ? 'bg-black/25 border-white/30 text-white'
                                        : 'bg-rose-950/80 border-rose-600/50 text-rose-300'
                                }`}
                                title={`${m.license}${bundled ? '' : ` · ${moduleNote}`}`}
                            >
                                {bundled ? 'GPL' : 'GPL · stub'}
                            </span>
                        )}
                        {isLive && (
                            <span
                                className={`shrink-0 text-[7px] font-bold uppercase tracking-wider px-1 py-0.5 rounded border ${
                                    isActive
                                        ? 'bg-black/25 border-white/30 text-white'
                                        : 'bg-amber-950/80 border-amber-600/50 text-amber-300'
                                }`}
                            >
                                Live
                            </span>
                        )}
                    </button>
                );
            })}
            </div>

            {liveHighFidActive && (
                <p
                    className="text-[8px] text-amber-300/90 font-mono leading-snug mt-0.5"
                    role="status"
                >
                    Live diode ladder · freeze uses highfid-cpu · falls back to Stock Open303 over CPU budget
                </p>
            )}
            {activeFamily === 'openrb338' && (
                <div
                    className="flex items-center gap-1 mt-0.5"
                    role="radiogroup"
                    aria-label="openrb-338 sound mode"
                >
                    <span className="text-[8px] font-mono uppercase tracking-wider text-rose-300/80 mr-auto">
                        Mode
                    </span>
                    {([
                        [OPENRB338_VINTAGE_MODEL_ID, 'vintage', 'Vintage'],
                        [OPENRB338_V2_MODEL_ID, 'v2', '2.0'],
                    ] as const).map(([id, mode, label]) => {
                        const checked = openrb338ModeForModel(model) === mode;
                        return (
                            <button
                                type="button"
                                key={id}
                                role="radio"
                                aria-checked={checked}
                                aria-label={`openrb-338 ${label} mode`}
                                onClick={() => { if (!checked) handleSelect(id); }}
                                className={`px-2 py-0.5 text-[8px] font-bold rounded border transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 ${
                                    checked ? openrbActive : inactiveStyle
                                }`}
                            >
                                {label}
                            </button>
                        );
                    })}
                </div>
            )}
            {activeFamily === 'openrb338' && moduleMissing && (
                <p
                    className="text-[8px] text-rose-300/90 font-mono leading-snug mt-0.5"
                    role="status"
                >
                    openrb-338 {isOpenrb338ModuleBundled() ? 'module failed to load' : 'module not bundled'} · plays Stock Open303 · song keeps this voice
                    {isOpenrb338ModuleBundled() && openrbFailure ? ` (${openrbFailure})` : ''}
                </p>
            )}
            {liveHighFidActive && onLiveAbChange && (
                <LiveAbControls
                    ab={liveAb ?? { armed: false, mix: DEFAULT_LIVE_AB_MIX }}
                    onChange={onLiveAbChange}
                />
            )}
            {usesHighFidCoefficients(model) && onHighFidCoefficientsChange && (
                <HighFidCoefficientControls
                    coefficients={highFidCoefficients}
                    onChange={onHighFidCoefficientsChange}
                />
            )}
            {selectionHint?.fallbackReason && (
                <p
                    className="text-[8px] text-amber-300/90 font-mono leading-snug mt-0.5"
                    role="status"
                    aria-live="polite"
                >
                    {selectionHint.fallbackReason}
                </p>
            )}
            {selectionHint && !selectionHint.fallbackReason && isOfflineOnlyTB303Model(model) && (
                <p
                    className="text-[8px] text-zinc-500 font-mono leading-snug mt-0.5"
                    role="status"
                >
                    Offline engine: {selectionHint.offlineEngine} · live uses Stock Open303
                </p>
            )}
        </div>
        </HelpTip>
    );
});
