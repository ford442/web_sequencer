/**
 * What every hyphon_native voice worklet (open303, prophecy, macro, drumkit)
 * reports about the shared wasm instance. Used by the processors and by
 * `hyphonNativeSession.ts`, which produces the stats.
 */

/** Link profile of the hyphon_native build: pthread (shared memory) or st. */
export type HyphonNativeThreading = 'pthread' | 'st';

/** Heap telemetry reported to the main thread (Engine HUD). */
export interface HyphonNativeHeapStats {
  /** hyphon_native memories alive in this audio session. Anything but 1 is a regression. */
  heapCount: number;
  initialPages: number;
  currentPages: number;
  growEvents: number;
  /** Voice processors currently holding handles on the shared instance. */
  voices: number;
  /** Link profile the instance was built from: pthread (shared memory) or st. */
  threading: HyphonNativeThreading;
}

/** Worklet → main thread, whenever the shared heap grows. */
export interface HyphonHeapMessage {
  type: 'hyphon-heap';
  data: HyphonNativeHeapStats;
}
