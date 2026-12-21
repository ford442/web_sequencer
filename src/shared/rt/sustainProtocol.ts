/**
 * Message protocol of `src/audio-worklets/sustain-processor.ts` (the sampler's
 * sustain / loop / arp voice). Both sides view their port through it (see
 * workletPort.ts). Payloads sit under `data`, except INIT_WASM which is flat.
 */
import type { RubberBandInitMessage } from './rubberbandProtocol';

/** Main thread → worklet. */
export type SustainInMessage =
  | RubberBandInitMessage
  | { type: 'loadBuffer'; data: { buffer: ArrayBufferLike } }
  /** Missing / 0 `start` → 0; missing / 0 `end` → the buffer length. */
  | { type: 'setLoopPoints'; data: { start?: number; end?: number } }
  /** Semitone offsets; a missing pattern restores the default major triad + octave. */
  | { type: 'setArpPattern'; data: { pattern?: number[] } }
  | { type: 'noteOn'; data: { pitch?: number } }
  | { type: 'noteOff' }
  /** Samples; missing / 0 → 4410. */
  | { type: 'setGrainSize'; data: { size?: number } }
  | { type: 'enableRubberBand'; data: { enabled?: boolean } };

/** Worklet → main thread. */
export type SustainOutMessage =
  | { type: 'READY' }
  | { type: 'ERROR'; error: string };
