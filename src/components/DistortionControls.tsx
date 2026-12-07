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
import { SILVER_KEY_STYLE, SILVER_PANEL_STYLE } from './distortionSilver';

export type DistortionControlsPatch = Partial<Pick<SynthParams, 'distortionSource' | 'distortionDrive' | 'distortionMix'>>;

interface DistortionControlsProps {
  /** The synth's oscillator family; nothing is rendered for families that run outside `Voice`'s stage chain (303 / Prophecy / Macro). */
  type?: OscillatorType;
  distortionSource?: DistortionSource;
  distortionDrive?: number;
  distortionMix?: number;
  onChange: (patch: DistortionControlsPatch) => void;
}

type DistortionAccent = 'cyan' | 'red' | 'blue' | 'silver' | 'neon' | 'python' | 'distressed';

interface AccentClasses {
  panel: string;
  active: string;
  label: string;
  border: string;
  ring: string;
  slider: string;
  /** An unselected source button on this panel; the default (dark zinc) when absent. */
  inactive?: string;
  /** Inline styles for what Tailwind classes cannot spell (a gradient that follows a rounded border). */
  panelStyle?: React.CSSProperties;
  activeStyle?: React.CSSProperties;
}

/**
 * One source's colours, spelled out in full so Tailwind sees every class. Cyan /
 * electric blue is the WASM OSC source's; rust red / burnt orange is the Rust
 * source's; matte black with white type and a blue waveform accent is the DWGS
 * source's (the DWGS oscillator panel's colours); brushed metal silver with a rainbow edge is
 * the C++ source's (`distortionSilver.ts`); glowing neon cyan on near-black is
 * the WebGPU source's (the WebGPU panel's colour, lit up); dark with Python green and
 * yellow is the Pyodide source's (the Pyodide panel's yellow); worn, faded steel blue /
 * cyan with a dashed frame is the JS source's (the JS / TS panel's colours, distressed).
 * `none` keeps the panel's
 * default (cyan) rather than another colour.
 */
const ACCENTS: Record<DistortionAccent, AccentClasses> = {
  cyan: {
    panel: 'bg-zinc-950/60',
    active: 'bg-gradient-to-b from-cyan-500 to-cyan-600 text-white border-cyan-400 shadow-[0_0_8px_rgba(6,182,212,0.4)]',
    label: 'text-cyan-400/60',
    border: 'border-cyan-500/10',
    ring: 'focus-visible:ring-cyan-500',
    slider: 'accent-cyan-500',
  },
  red: {
    panel: 'bg-zinc-950/60',
    active: 'bg-gradient-to-b from-red-600 to-orange-700 text-white border-red-500 shadow-[0_0_8px_rgba(220,38,38,0.45)]',
    label: 'text-red-400/60',
    border: 'border-red-500/20',
    ring: 'focus-visible:ring-red-500',
    slider: 'accent-red-600',
  },
  blue: {
    // Matte black, white type, the blue of the DWGS waveform art.
    panel: 'bg-black/90',
    active: 'bg-gradient-to-b from-neutral-900 to-black text-white border-blue-500 shadow-[inset_0_-2px_0_rgba(59,130,246,0.9),0_0_6px_rgba(59,130,246,0.35)]',
    label: 'text-blue-300/70',
    border: 'border-blue-500/25',
    ring: 'focus-visible:ring-blue-500',
    slider: 'accent-blue-500',
  },
  silver: {
    // Brushed metal with a rainbow edge: dark type on the sheen, gunmetal keys with a rainbow lip.
    panel: 'bg-zinc-400 border-transparent',
    active: 'text-white border-transparent shadow-[0_1px_3px_rgba(0,0,0,0.45)]',
    label: 'text-zinc-800',
    border: 'border-transparent',
    ring: 'focus-visible:ring-zinc-700',
    slider: 'accent-zinc-700',
    inactive: 'bg-gradient-to-b from-zinc-200 to-zinc-300 text-zinc-700 border-zinc-500/60 hover:text-zinc-950',
    panelStyle: SILVER_PANEL_STYLE,
    activeStyle: SILVER_KEY_STYLE,
  },
  neon: {
    // Near-black, so the glow reads; the cyan is brighter than the WASM OSC one and lit.
    panel: 'bg-black/90 shadow-[0_0_14px_rgba(34,211,238,0.28),inset_0_0_10px_rgba(34,211,238,0.08)]',
    active: 'bg-gradient-to-b from-cyan-300 to-cyan-500 text-black border-cyan-200 shadow-[0_0_12px_rgba(34,211,238,0.9)]',
    label: 'text-cyan-300 [text-shadow:0_0_6px_rgba(34,211,238,0.9)]',
    border: 'border-cyan-300/60',
    ring: 'focus-visible:ring-cyan-300',
    slider: 'accent-cyan-300',
  },
  python: {
    // Dark, like the Pyodide panel, with Python's two colours: yellow for the frame, green for the type.
    panel: 'bg-neutral-950/95',
    active: 'bg-gradient-to-b from-green-500 to-yellow-400 text-black border-yellow-300 shadow-[0_0_8px_rgba(250,204,21,0.45)]',
    label: 'text-green-400/80',
    border: 'border-yellow-400/40',
    ring: 'focus-visible:ring-yellow-400',
    slider: 'accent-green-500',
  },
  distressed: {
    // Weathered: desaturated slate, a dashed frame and faded blue / cyan, like the JS / TS panel worn thin.
    panel: 'bg-slate-900/70',
    active: 'bg-gradient-to-b from-sky-700 to-cyan-800 text-cyan-100 border-sky-500/70 shadow-[inset_0_0_6px_rgba(8,47,73,0.85),0_0_5px_rgba(14,165,233,0.3)]',
    label: 'text-sky-300/60',
    border: 'border-dashed border-sky-600/40',
    ring: 'focus-visible:ring-sky-500',
    slider: 'accent-sky-600',
  },
};

const SOURCE_ACCENT: Record<DistortionSource, DistortionAccent> = {
  none: 'cyan',
  native: 'distressed',
  wam: 'cyan',
  rust: 'red',
  cpp: 'silver',
  dwgs: 'blue',
  webgpu: 'neon',
  pyodide: 'python',
};

/**
 * Post-filter distortion panel (#1663): a source (Off / JS / WASM OSC / Rust / C++ / DWGS / WebGPU / Pyodide)
 * and its DRIVE / MIX knobs. It applies after any oscillator family and any filter source,
 * so it is chosen here, apart from both. Each source has one accent — distressed blue /
 * cyan for JS (the always-available graph-native one), cyan for WASM
 * OSC, rust red for Rust, brushed silver with a rainbow edge for C++, black / white with a blue accent for DWGS, glowing neon cyan
 * for WebGPU, dark with Python green / yellow for Pyodide — on whichever
 * synth it sits, so a source reads the same
 * wherever it is selected, and the panel takes the colour of the one chosen. When
 * a stage cannot run the JS distortion plays instead and the notice below says so.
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

  const accentName = SOURCE_ACCENT[source];
  const accent = ACCENTS[accentName];
  const inactive = accent.inactive ?? 'bg-gradient-to-b from-zinc-800 to-zinc-900 text-zinc-400 border-zinc-700 hover:text-zinc-200';
  const label = `text-[7px] font-mono uppercase tracking-widest w-12 shrink-0 ${accent.label}`;
  const btn = `flex-1 px-1.5 py-0.5 text-[8px] font-bold rounded border transition-all focus:outline-none focus-visible:ring-2 ${accent.ring} focus-visible:ring-offset-2 focus-visible:ring-offset-[#0f1115]`;
  const enabled = source !== 'none';

  return (
    <div
      className={`flex flex-col gap-1 p-1.5 rounded-md ${accent.panel} border ${accent.border}`}
      style={accent.panelStyle}
      role="group"
      aria-label="Distortion controls"
      data-testid="distortion-controls"
      data-accent={accentName}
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
              className={`${btn} ${source === s ? ACCENTS[SOURCE_ACCENT[s]].active : inactive}`}
              style={source === s ? ACCENTS[SOURCE_ACCENT[s]].activeStyle : undefined}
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
          className={`flex-1 ${accent.slider}`}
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
          className={`flex-1 ${accent.slider}`}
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
          {DISTORTION_SOURCE_LABELS[source]} distortion unavailable — {fallback.activeBackend === 'native'
            ? `using the ${DISTORTION_SOURCE_LABELS.native} distortion.`
            : 'playing without distortion.'} {fallback.reason}
        </p>
      )}
    </div>
  );
});

DistortionControls.displayName = 'DistortionControls';
