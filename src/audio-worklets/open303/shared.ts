// src/audio-worklets/open303/shared.ts
// Small pieces shared across the open303-processor.ts split.

import { nowMs } from '../../shared/rt/time';
import type { Open303EngineFamily } from '../../shared/rt/open303Protocol';

/**
 * Open303Param id of each setter Open303Oscillator.setParam names. Every 303
 * engine (open303, jc303, high-fid) shares these ids, so a PARAM_SET record
 * (#1497) carries one as its target; the worklet's legacy `param` message
 * names the setter as `jc303_<setter>`.
 */
export const OPEN303_PARAM_IDS: Readonly<Record<string, number>> = {
    setWaveform: 0,   // OPEN303_WAVEFORM
    setTuning: 1,     // OPEN303_TUNING
    setCutoff: 2,     // OPEN303_CUTOFF
    setResonance: 3,  // OPEN303_RESONANCE
    setEnvMod: 4,     // OPEN303_ENV_MOD
    setDecay: 5,      // OPEN303_DECAY
    setAccent: 6,     // OPEN303_ACCENT
    setVolume: 7,     // OPEN303_VOLUME
    setFilterMode: 8, // OPEN303_FILTER_MODE
};

/**
 * DSP engine families this processor can route a block to. `openrb338` is the
 * optional GPL module (#1537): routed only once the main thread has posted it
 * (`init-openrb338`); without it the worklet plays stock open303.
 */
export type EngineFamily = Open303EngineFamily;

/** Families the main thread may request in `set-303-model`. */
export type RequestedEngineFamily = EngineFamily;

// Synth state (using const object instead of enum for erasableSyntaxOnly compatibility)
export const SynthState = {
    UNINITIALIZED: 'uninitialized',
    INITIALIZING: 'initializing',
    READY: 'ready',
    FAILED: 'failed',
    FALLBACK: 'fallback'
} as const;

export type SynthStateType = typeof SynthState[keyof typeof SynthState];

/** performance.now() where the scope has it, else Date.now() (see shared/rt/time). */
export const getTime = nowMs;
