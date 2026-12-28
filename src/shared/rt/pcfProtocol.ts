/**
 * Message protocol of `src/audio-worklets/pcf-processor.ts` (Pattern Controlled
 * Filter), shared with its host (src/engines/PcfEffect.ts). Both sides view the
 * port through it (see workletPort.ts). The worklet posts nothing back.
 *
 * Besides the control messages the port also carries the control plane's
 * `hyphon-rt-events` batches (eventTransport.ts) once `attach-events` has set
 * up an inbox; the worklet hands those to the inbox before it looks at `type`.
 */
import type { EventBatchMessage, EventTransport } from './eventTransport';

/** `set-params` payload (also `processorOptions.params`): every field optional, absent = unchanged. Cutoff, resonance, envAmount and decay are MIDI-style 0–127. */
export interface PcfParamsData {
  /** 0 = low-pass, 1 = band-pass, 2 = high-pass. */
  filterType?: number;
  cutoff?: number;
  resonance?: number;
  envAmount?: number;
  decay?: number;
}

/** `set-transport` payload: every field optional, absent = unchanged. */
export interface PcfTransportData {
  playing?: boolean;
  bpm?: number;
  /** Jumps the pattern to this step (modulo its length) and re-triggers it. */
  stepIndex?: number;
  /** The steps come as `PatternStep` records, in a song whose tempo changes (#1828), and the pattern does not count them itself. */
  external?: boolean;
}

/** Transport an offline render starts with, from the first block. */
export interface PcfInitTransport {
  playing: boolean;
  bpm: number;
  /**
   * Context seconds of each pattern step, ascending from step 0, for a song
   * whose tempo changes (#1828). The pattern moves on these and `bpm` is not
   * read; past the last one it keeps the last step's length.
   */
  stepTimes?: readonly number[];
}

/**
 * Payload for the `set-automation` message.
 *
 * Each field is independently optional; the presence/absence of a key
 * controls whether the corresponding automation override is modified:
 *  - `key present, value is number`  → activate/update that override
 *  - `key present, value is null`    → clear (deactivate) that override
 *  - `key absent`                    → leave the override unchanged
 */
export interface PcfAutomationData {
  /** Absolute cutoff frequency in Hz (overrides pattern-driven cutoff). */
  cutoffHz?: number | null;
  /** Resonance as a MIDI value 0–127 (overrides base resonance). */
  resonanceMidi?: number | null;
  /** Envelope amount as a normalised 0–1 value (overrides base envAmount). */
  envAmountNorm?: number | null;
}

/**
 * One timed automation change for offline renders. `time` is in context
 * seconds; the remaining fields follow {@link PcfAutomationData}.
 */
export interface PcfTimelineEvent extends PcfAutomationData {
  time: number;
}

/** Payload of each control message, by `type`. */
export interface PcfControlData {
  'set-params': PcfParamsData;
  /** 0–127 per step, at most 32 steps used. */
  'set-pattern': number[];
  'set-transport': PcfTransportData;
  'set-enabled': boolean;
  'set-automation': PcfAutomationData | null;
  'set-timeline': PcfTimelineEvent[];
  /** The EventBus route: where the worklet reads frame-stamped records from. */
  'attach-events': EventTransport;
}

/** The control message of each `type`, so a sender generic over the key can build one without a cast. */
export type PcfControlMessageOf = {
  [K in keyof PcfControlData]: { type: K; data: PcfControlData[K] };
};

/** A control message: `{ type, data }` for each key of {@link PcfControlData}. */
export type PcfControlMessage = PcfControlMessageOf[keyof PcfControlData];

/** Main thread → worklet. */
export type PcfInMessage = PcfControlMessage | EventBatchMessage;
