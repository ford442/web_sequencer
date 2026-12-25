/**
 * Message protocol of `src/audio-worklets/open303-processor.ts` (one TB-303
 * voice on the shared hyphon_native instance) and its hosts: Open303Oscillator,
 * LiveHighFidAbPair, Openrb338ModuleLink and the status listener. Both sides
 * view the port through it (see workletPort.ts).
 *
 * Notes and params normally travel as control-plane records on the EventBus
 * route (eventTransport.ts), whose `hyphon-rt-events` batches the worklet
 * hands to its inbox before it looks at `type`; the noteOn / noteOff / param /
 * allNotesOff messages stay for tools and tests.
 */
import type { EventBatchMessage, EventTransport } from './eventTransport';
import { typedPort } from './workletPort';
import type { HyphonHeapMessage, HyphonNativeHeapStats, HyphonNativeThreading } from './nativeVoiceProtocol';

/**
 * DSP engine families the processor can route a block to. `openrb338` is the
 * optional GPL module: routed only once the main thread has posted it.
 */
export type Open303EngineFamily = 'open303' | 'jc303' | 'highfid' | 'openrb338';

/** `init-wasm` payload. */
export interface Open303InitData {
  wasmBytes?: ArrayBuffer;
  sampleRate?: number;
  isThreaded?: boolean;
  /** Which hyphon_native build `wasmBytes` is; derived from `isThreaded` when absent. */
  variant?: HyphonNativeThreading;
  memoryPages?: number;
  /** Bare export name → minified export name (hyphon_wasm_export_map.json). */
  exportMap?: Record<string, string>;
  /** EngineEventSink.transport of the EventBus route; absent = no control plane. */
  events?: EventTransport;
}

/** Main thread → worklet. */
export type Open303InMessage =
  | { type: 'init-wasm'; data: Open303InitData }
  | { type: 'dispose' }
  | { type: 'noteOn'; data: { note?: number; velocity?: number; audioTime?: number; slide?: boolean } }
  | { type: 'noteOff'; data: { note?: number; audioTime?: number } }
  | { type: 'allNotesOff' }
  | { type: 'set-engine'; data: { engine?: Open303EngineFamily } }
  | { type: 'set-303-model'; data: { model?: string; engine?: Open303EngineFamily; oversample?: number } }
  /** `func` is the setter's name prefixed `jc303_` (open303/shared.ts OPEN303_PARAM_IDS). */
  | { type: 'param'; data: { func?: string; value?: number; audioTime?: number } }
  /** The compiled openrb338.wasm, or `module: null` with the reason it is missing. */
  | { type: 'init-openrb338'; data?: { bytes?: ArrayBuffer | null; url?: string; reason?: string } }
  | { type: 'set-live-ab'; data?: { armed?: boolean } }
  /** Diode-ladder coefficients as an object; `null` = canonical. */
  | { type: 'set-highfid-coeffs'; data?: { coefficients?: object | null } }
  /** The SharedArrayBuffer table the UI morphs and the worklet polls. */
  | { type: 'attach-highfid-coeff-table'; data?: { buffer?: SharedArrayBuffer } }
  | EventBatchMessage;

/** Worklet → main thread (besides `worklet-perf` reports). */
export type Open303OutMessage =
  | { type: 'ready'; heap: HyphonNativeHeapStats | undefined }
  | { type: 'error'; error: string; recoverable: boolean }
  | HyphonHeapMessage
  | { type: 'engine-changed'; data: { engine: Open303EngineFamily } }
  | { type: 'model-changed'; data: { model: string; engine: Open303EngineFamily } }
  | { type: 'live-ab-changed'; data: { armed: boolean } }
  | { type: 'live-ab-cpu'; data: { stockPercent: number; highFidPercent: number } }
  | { type: 'live-highfid-unavailable'; data: { model: string; reason: string; fallbackModel: string } }
  | { type: 'openrb338-unavailable'; data: { model: string; reason: string; fallbackModel: string } }
  | {
      type: 'live-highfid-degraded';
      data: { reason: string; cpuPercent: number; underruns: number; fallbackModel: string; ab: boolean };
    };

/** A host's view of a voice's port: sends `Open303InMessage`, receives nothing it reads through this view. */
export const open303Port = (port: object) => typedPort<never, Open303InMessage>(port);
