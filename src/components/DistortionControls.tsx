import React, { memo } from 'react';
import type { DistortionSource, OscillatorType, SynthParams } from '../types';
import {
  DISTORTION_SOURCES,
  DISTORTION_SOURCE_DESCRIPTIONS,
  DISTORTION_SOURCE_LABELS,
  distortionKnobs,
  distortionSourceIssueId,
  resolveDistortionSource,
} from '../engines/backends/distortionSource';
import { useEngineDegradation } from '../stores/engineDegradationStore';
import { VOICE_FILTER_OSC_TYPES } from './FilterSourceSelector';

export type DistortionControlsPatch = Partial<Pick<SynthParams, 'distortionSource' | 'distortionDrive' | 'distortionMix'>>;

interface DistortionControlsProps {
  /** The synth's oscillator family; nothing is rendered for families that run outside `Voice`'s stage chain (303 / Prophecy / Macro). */
  type?: OscillatorType;
  distortionSource?: DistortionSource;
  distortionDrive?: number;
  distortionMix?: number;
  onChange: (patch: DistortionControlsPatch) => void;
}

/**
 * Post-filter distortion panel (#1663): a source (Off / WASM OSC) and its DRIVE / MIX
 * knobs. It applies after any oscillator family and any filter source, so it is
 * chosen here, apart from both. The WASM OSC source's accent is cyan / electric blue
 * (the WASM OSC panel's colour) on whichever synth it sits, so the source reads the
 * same wherever it is selected. When the stage cannot run the note plays undistorted
 * and the notice below says so.
 */
export const DistortionControls: React.FC<DistortionControlsProps> = memo(({
  type,
  distortionSource,
  distortionDrive,
  distortionMix,
  onChange,
}) => {
  const degradation = useEngineDegradation();
  if (type !== undefined && !VOICE_FILTER_OSC_TYPES.has(type)) return null;

  const source = resolveDistortionSource(distortionSource);
  const { drive, mix } = distortionKnobs({ distortionDrive, distortionMix });
  const fallback = source !== 'none'
    ? degradation.find((issue) => issue.id === distortionSourceIssueId(source) && issue.status === 'active')
    : undefined;

  const active = 'bg-gradient-to-b from-cyan-500 to-cyan-600 text-white border-cyan-400 shadow-[0_0_8px_rgba(6,182,212,0.4)]';
  const inactive = 'bg-gradient-to-b from-zinc-800 to-zinc-900 text-zinc-400 border-zinc-700 hover:text-zinc-200';
  const label = 'text-[7px] font-mono uppercase tracking-widest w-12 shrink-0 text-cyan-400/60';
  const btn = 'flex-1 px-1.5 py-0.5 text-[8px] font-bold rounded border transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0f1115]';
  const enabled = source !== 'none';

  return (
    <div
      className="flex flex-col gap-1 p-1.5 rounded-md bg-zinc-950/60 border border-cyan-500/10"
      role="group"
      aria-label="Distortion controls"
      data-testid="distortion-controls"
      data-accent="cyan"
    >
      <div className="flex items-center gap-1" role="group" aria-label="Distortion source">
        <span className={label} aria-hidden="true">Distort</span>
        <div className="flex flex-1 gap-1">
          {DISTORTION_SOURCES.map((s) => (
            <button
              type="button"
              key={s}
              onClick={() => onChange({ distortionSource: s })}
              aria-pressed={source === s}
              title={DISTORTION_SOURCE_DESCRIPTIONS[s]}
              aria-label={`${DISTORTION_SOURCE_LABELS[s]} distortion source`}
              className={`${btn} ${source === s ? active : inactive}`}
            >
              {DISTORTION_SOURCE_LABELS[s]}
            </button>
          ))}
        </div>
      </div>
      <label className={`flex items-center gap-1 ${enabled ? '' : 'opacity-40'}`}>
        <span className={label}>Drive</span>
        <input
          type="range"
          className="flex-1 accent-cyan-500"
          aria-label="Distortion drive"
          min={0}
          max={1}
          step={0.01}
          value={drive}
          disabled={!enabled}
          onChange={(e) => onChange({ distortionDrive: Number(e.target.value) })}
        />
      </label>
      <label className={`flex items-center gap-1 ${enabled ? '' : 'opacity-40'}`}>
        <span className={label}>Mix</span>
        <input
          type="range"
          className="flex-1 accent-cyan-500"
          aria-label="Distortion mix"
          min={0}
          max={1}
          step={0.01}
          value={mix}
          disabled={!enabled}
          onChange={(e) => onChange({ distortionMix: Number(e.target.value) })}
        />
      </label>
      {fallback && (
        <p role="status" className="text-[7px] leading-tight text-amber-400" title={fallback.reason}>
          {DISTORTION_SOURCE_LABELS[source]} distortion unavailable — playing without distortion. {fallback.reason}
        </p>
      )}
    </div>
  );
});

DistortionControls.displayName = 'DistortionControls';
