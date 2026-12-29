/** MIDI clock sync modes for Hyphon transport. */

// Clock constants live in src/shared/rt/clock.ts so the clock worklet can use
// them too; re-exported here for the main-thread callers.
export {
  AUDIO_SCHEDULE_LOOKAHEAD_MS,
  BPM_MAX,
  BPM_MIN,
  HOLDOVER_BEAT_PERIODS,
  HOLDOVER_STOP_BEATS,
  MIDI_PPQN,
  MIDI_TICKS_PER_STEP,
  STEP_LOOKAHEAD_MARGIN_MS,
  STEP_LOOKAHEAD_MAX_MS,
  STEP_LOOKAHEAD_MS,
} from '../../shared/rt/clock';

import type { ClockPlan } from './clockPlan';

export type TransportSyncMode = 'internal' | 'master' | 'slave';

export type TransportSyncState =
  | 'stopped'
  | 'synced'
  | 'holdover'
  | 'degraded'
  | 'armed';

export interface TransportSyncTelemetry {
  mode: TransportSyncMode;
  state: TransportSyncState;
  deviceName: string | null;
  measuredBpm: number | null;
  phaseErrorMs: number;
  jitterMs: number;
  droppedClocks: number;
  isPlaying: boolean;
}

/**
 * `step` wraps at the pattern length; `absStep` counts every step since the
 * transport started (never wraps) — per-track loops and swing parity use it.
 */
export type StepCallback = (step: number, audioTime: number, absStep: number) => void;

/** Where a run of the clock begins: absolute step `absStep`, falling at `audioTime` (AudioContext seconds). */
export interface ClockStart {
  audioTime: number;
  absStep: number;
  /** Seconds of count-in the start leaves before it, when there is one (#1812). */
  leadInSec?: number;
}

/** What PLAY asks for: the step a run begins with, and the count-in before it. */
export interface StartRequest {
  absStep: number;
  leadInSec: number;
  /**
   * Begin late enough that the first step is posted its whole lookahead before it
   * sounds. Otherwise a run from step 0 begins in the next block, and what is
   * scheduled on it is already late.
   */
  onTime?: boolean;
  /** The run plays a song whose tempo changes: its steps are timed by the tempo map (#1828). */
  mapped?: boolean;
}

/**
 * Decides, as the clock is about to start, where the run begins. Null: as
 * requested. A collab room sets one to start on its bar (#1597 P5).
 */
export type StartPlanner = (context: AudioContext, request: StartRequest) => ClockStart | null;

/** The timing of a run whose first step is `absStep`, or null for one tempo. */
export type PlanTiming = (absStep: number) => ClockPlan | null;

export interface TransportClock {
  start(): void;
  stop(): void;
  setTempo(bpm: number): void;
  setSwing(swing: number): void;
  setSteps(steps: number): void;
  resync(): void;
  /** How long the coming steps last in a song whose tempo changes, or null for one tempo (#1828). Not in slave mode. */
  setTiming?(plan: ClockPlan | null): void;
  /** Move the steps still to come by `seconds`. Not in slave mode, where they are somebody else's. */
  nudge?(seconds: number): void;
  onStep(cb: StepCallback): () => void;
  getTelemetry(): TransportSyncTelemetry;
  dispose(): void;
}

export interface TransportClockOptions {
  context: AudioContext;
  tempo: number;
  swing: number;
  steps: number;
  mode: TransportSyncMode;
  inputDeviceId?: string | null;
  outputDeviceId?: string | null;
}
