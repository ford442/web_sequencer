/**
 * Message protocol between the singing-voice host (src/engines/singing-voice,
 * src/audio/offline/vocal, src/utils/workletPerfBridge, the sampler panel) and
 * `src/audio-worklets/rubberband-processor.ts`. Both sides view their port
 * through it (see workletPort.ts).
 *
 * The worklet also posts `worklet-perf` reports (WorkletPerfReporter) on the
 * same port; they are not part of this union because the reporter owns that
 * shape and receivers filter on `type` before reading anything else.
 */

/** Which vocal FX chain the worklet runs. */
export type RubberBandFxBackend = 'ts' | 'native';

/** The INIT_WASM message: shared by the singing-voice and sustain worklets, which run the same stretcher. */
export interface RubberBandInitMessage {
  type: 'INIT_WASM';
  inputBuffer: SharedArrayBuffer;
  outputBuffer: SharedArrayBuffer;
  /** The bytes of public/rubberband.wasm, fetched on the main thread. */
  wasmBinary: ArrayBuffer | ArrayBufferView<ArrayBuffer>;
  baseUrl?: string;
  /** Sidechain trigger rings (sidechainTriggerRing.ts); anything that is not a valid ring is ignored. */
  drumSidechainSAB?: SharedArrayBuffer | null;
  bassSidechainSAB?: SharedArrayBuffer | null;
  /** `'ts'` forces the TypeScript FX chain; anything else picks the native one. */
  fxBackend?: RubberBandFxBackend;
}

/** Main thread → worklet. Every message but INIT_WASM and setAutoFollow carries its payload under `data`. */
export type RubberBandInMessage =
  | RubberBandInitMessage
  | { type: 'loadBuffer'; data: { buffer: ArrayBufferLike } }
  | { type: 'setCustomWindowShape'; data: { shape?: number[] } }
  | {
      type: 'setPhonemeData';
      /** `sharedBuffer: null` (with `ratios: null`) clears the phrase timing. */
      data: { sharedBuffer: SharedArrayBuffer | null; ratios?: number[] | null };
    }
  | { type: 'SYNC'; data: { id: number } }
  | {
      type: 'noteOn';
      data: {
        pitch?: number;
        targetHz?: number;
        velocity?: number;
        startSample?: number;
        endSample?: number;
        reverse?: boolean;
      };
    }
  | { type: 'setReverse'; data: { reverse: boolean } }
  | { type: 'noteOff'; data?: { time?: number } }
  | { type: 'setStretchProfile'; data: { profile: string } }
  | { type: 'setAutoFollow'; enabled: boolean }
  | { type: 'setCustomGrainEnvelope'; data: { shape?: number[] } };

/** Worklet → main thread (besides `worklet-perf` reports). */
export type RubberBandOutMessage =
  | { type: 'READY'; fxBackend: RubberBandFxBackend; fxReason?: string }
  | { type: 'ERROR'; error: string }
  | { type: 'FX_BACKEND'; backend: RubberBandFxBackend; reason: string }
  | { type: 'SYNCED'; id: number };
