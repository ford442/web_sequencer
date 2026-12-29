/** Song-level modulators: sources that move knobs on their own (docs/automation.md, "Modulators"). */

import type { AutomationTarget } from './automation';
import type { TrackKey } from './pattern';

export type LfoShape = 'sine' | 'triangle' | 'saw' | 'square' | 'sh' | 'custom';

/** A synced LFO's period: note values, then whole bars. */
export type LfoDivision =
  | '1/32' | '1/16T' | '1/16' | '1/8T' | '1/8' | '1/8D' | '1/4T' | '1/4' | '1/4D' | '1/2'
  | '1 bar' | '2 bars' | '4 bars' | '8 bars';

/**
 * Where an LFO's phase starts over: never (`free`: it runs along the song),
 * on the pattern's first step, or on each note of a track.
 */
export type LfoReset = 'free' | 'pattern' | 'note';

/** What a source moves. `target` and `parameter` are an automation lane's. */
export interface ModDestination {
  target: AutomationTarget;
  parameter: string;
  /** -1…1: how far, in lane values, a source at 1 pushes the parameter. */
  depth: number;
}

interface ModSourceBase {
  /** Stable: peers' edits to different sources merge, and it seeds the random ones. */
  id: string;
  enabled: boolean;
  /** At most `MAX_MOD_DESTINATIONS`. */
  destinations: ModDestination[];
}

/** An oscillator, -1…1. */
export interface LfoSource extends ModSourceBase {
  kind: 'lfo';
  shape: LfoShape;
  /** `true`: `division` of the tempo; `false`: `rateHz`. */
  sync: boolean;
  division: LfoDivision;
  rateHz: number;
  /** 0–1: the phase it starts at. */
  phase: number;
  reset: LfoReset;
  /** The track whose notes restart it (`reset: 'note'`). */
  resetTrack: TrackKey;
  /** `shape: 'custom'`: one period, 0–1 with 0.5 neutral (what `DrawableLFO` draws). */
  customLfoShape?: number[];
}

/** The level of a mixer strip, 0…1. */
export interface FollowerSource extends ModSourceBase {
  kind: 'follower';
  track: TrackKey;
  /** Linear gain ahead of the envelope. */
  gain: number;
  attackMs: number;
  releaseMs: number;
}

/** A new value on every step, -1…1. */
export interface RandomSource extends ModSourceBase {
  kind: 'random';
  /** 0: jumps. 1: glides through the whole step. */
  smooth: number;
}

export type ModSource = LfoSource | FollowerSource | RandomSource;

export interface SongModulation {
  /** Every random value of the song's modulators comes from this. */
  seed: number;
  /** At most `MAX_MOD_SOURCES`. */
  sources: ModSource[];
}
