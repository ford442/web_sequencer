/**
 * Test harness for open303-processor (shared by the openrb-338 processor
 * tests): a fake AudioWorklet scope, the processor booted on a fake
 * hyphon_native session, block rendering and a main-thread event route.
 */
import { resolve } from 'node:path';
import { afterAll, beforeAll, expect, vi } from 'vitest';
import { resetHyphonNativeSessionForTests } from '../hyphonNativeSession';
import { OPENRB338_REST_ARG } from '../openrb338';
import {
  parseTb303DeviceChunk,
  TB303_CHUNK_PAYLOAD_SIZE,
  TB303_FLAG_ACCENT,
  TB303_FLAG_REST,
  TB303_FLAG_TRANSPOSE_UP,
  TB303_PATTERN_DATA_OFFSET,
} from '../../importers/rbs/devlLayout';
import { convertTb303ToPartSequence } from '../../importers/rbs/importer/patternConversion';
import type { RbsImportOptions } from '../../importers/rbs/types';
import type { PartSequence } from '../../types';
import { EventBus } from '../../audio/controlPlane/EventBus';
import { VoiceEventRoute } from '../../audio/controlPlane/VoiceEventRoute';

const OPEN303 = 1;
export const BLOCK = 128;
export const ROOT = resolve(__dirname, '../../..');
export const OPENRB_WASM = resolve(ROOT, 'openrb338/pkg/openrb338.wasm');

export class FakePort {
  onmessage: ((e: MessageEvent) => unknown) | null = null;
  readonly posted: Array<{ type: string; data?: Record<string, unknown> }> = [];
  postMessage(msg: { type: string; data?: Record<string, unknown> }) {
    this.posted.push(structuredClone(msg));
  }
  addEventListener() {}
  removeEventListener() {}
  deliver(data: unknown) {
    return this.onmessage?.({ data } as MessageEvent);
  }
}

export type Voice = {
  port: FakePort;
  process: (inputs: Float32Array[][], outputs: Float32Array[][], params: Record<string, Float32Array>) => boolean;
};
type VoiceCtor = new () => Voice;
export const registered = new Map<string, VoiceCtor>();
const g = globalThis as unknown as {
  currentFrame?: number;
  sampleRate?: number;
  AudioWorkletProcessor?: new () => { port: FakePort };
  registerProcessor?: (name: string, ctor: VoiceCtor) => void;
};

/** The bytes of a valid, empty module: what `init-openrb338` carries. */
export function emptyModuleBytes(): ArrayBuffer {
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]).buffer;
}

/** Register open303-processor against the fakes; call once per test file. */
export function installOpen303Processor(): void {
  beforeAll(async () => {
    g.AudioWorkletProcessor = class {
      readonly port = new FakePort();
    };
    g.registerProcessor = (name, ctor) => registered.set(name, ctor);
    await import('../open303-processor');
  });
  afterAll(() => {
    delete g.currentFrame;
    delete g.sampleRate;
  });
}

/** The processor on a fake hyphon_native session at `rate`. */
export async function bootProcessor(rate: number, events?: unknown): Promise<{ voice: Voice; calls: string[] }> {
  resetHyphonNativeSessionForTests();
  g.sampleRate = rate;
  const calls: string[] = [];
  const RealMemory = WebAssembly.Memory;
  let memory: WebAssembly.Memory;
  const memorySpy = vi.spyOn(WebAssembly, 'Memory').mockImplementation(function (desc: WebAssembly.MemoryDescriptor) {
    memory = new RealMemory({ initial: 1, maximum: 4, shared: desc.shared });
    return memory;
  } as unknown as typeof WebAssembly.Memory);
  vi.spyOn(WebAssembly, 'compile').mockResolvedValue({} as WebAssembly.Module);
  vi.spyOn(WebAssembly.Module, 'imports').mockReturnValue([{ module: 'a', name: 'a', kind: 'memory' }]);
  const instantiateSpy = vi.spyOn(WebAssembly, 'instantiate').mockImplementation(((_m: WebAssembly.Module, imports: WebAssembly.Imports) => {
    const api = (prefix: string, handle: number) => ({
      [`${prefix}_create`]: () => handle,
      [`${prefix}_destroy`]: () => {},
      [`${prefix}_init`]: () => 1,
      [`${prefix}_push_event`]: () => { calls.push(`${prefix}_push_event`); return 1; },
      [`${prefix}_cancel_notes`]: () => calls.push(`${prefix}_cancel_notes`),
      [`${prefix}_flush`]: () => calls.push(`${prefix}_flush`),
      [`${prefix}_all_notes_off`]: () => calls.push(`${prefix}_all_notes_off`),
      [`${prefix}_set_param`]: () => calls.push(`${prefix}_set_param`),
      [`${prefix}_render`]: (h: number, _start: number, frames: number) => {
        calls.push(`${prefix}_render`);
        const ptr = 4096 + h * 1024;
        new Float32Array(memory.buffer, ptr, frames).fill(h / 10);
        return ptr;
      },
    });
    const exports = {
      memory: (imports as { a: { a: WebAssembly.Memory } }).a.a,
      malloc: () => 1024,
      free: () => {},
      __wasm_call_ctors: () => {},
      ...api('open303', OPEN303),
      ...api('jc303', 2),
    };
    return Promise.resolve({ exports } as unknown as WebAssembly.Instance);
  }) as unknown as typeof WebAssembly.instantiate);
  vi.spyOn(console, 'log').mockImplementation(() => {});

  const voice = new (registered.get('open303-processor')!)();
  await voice.port.deliver({
    type: 'init-wasm',
    data: { wasmBytes: new ArrayBuffer(8), sampleRate: rate, isThreaded: false, variant: 'st', memoryPages: 256, exportMap: {}, events },
  });
  expect(voice.port.posted.map((m) => m.type)).toContain('ready');
  // The openrb module is real wasm: put the real Memory / instantiate back.
  memorySpy.mockRestore();
  instantiateSpy.mockRestore();
  voice.port.posted.length = 0;
  calls.length = 0;
  return { voice, calls };
}

export function renderBlock(voice: Voice, frame: number): Float32Array[] {
  g.currentFrame = frame;
  const out = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  voice.process([], [out, [new Float32Array(BLOCK), new Float32Array(BLOCK)]], {});
  return out;
}

/** The main thread's VoiceEventRoute on batched messages, delivered to `voice` on flush. */
export function openRoute(rate: number) {
  const bus = new EventBus({ autoFlush: false });
  const pending: unknown[] = [];
  const route = new VoiceEventRoute(bus);
  const transport = route.open({ postMessage: (m: unknown) => pending.push(m) }, { sampleRate: rate, sharedMemory: false, voiceRing: false });
  const flush = async (voice: Voice) => {
    bus.flushAll();
    for (const m of pending.splice(0)) await voice.port.deliver(m);
  };
  /** What Open303Oscillator.rest sends: the rest, then its note-off. */
  const rest = (note: number, velocity: number, on: number, off: number) => {
    route.noteOn(note, velocity, on, OPENRB338_REST_ARG);
    route.noteOff(note, off, OPENRB338_REST_ARG);
  };
  return { route, transport, flush, rest };
}

/** DEVL "303 " steps as `[pitch byte, flags]`: notes, plain and accented rests, a transposed rest. */
export const REST_FIXTURE_STEPS: ReadonlyArray<readonly [number, number]> = [
  [0, 0], [7, TB303_FLAG_REST], [3, TB303_FLAG_ACCENT], [10, TB303_FLAG_REST | TB303_FLAG_ACCENT],
  [5, TB303_FLAG_REST | TB303_FLAG_TRANSPOSE_UP], [0, 0], [2, TB303_FLAG_REST], [9, 0],
];

/** One DEVL "303 " pattern of `steps`, imported through the real parser and converter (rests kept). */
export function importDevlTb303Part(steps: ReadonlyArray<readonly [number, number]>): PartSequence {
  const payload = new Uint8Array(TB303_CHUNK_PAYLOAD_SIZE);
  const base = TB303_PATTERN_DATA_OFFSET;
  payload[2] = 64; // TUNE centred
  payload[base + 1] = steps.length;
  steps.forEach(([pitch, flags], s) => {
    payload[base + 2 + s * 2] = pitch;
    payload[base + 3 + s * 2] = flags;
  });
  const pattern = parseTb303DeviceChunk(payload, 0)[0];
  const ctx = { options: {} as RbsImportOptions, stepStats: { slideCount: 0, accentCount: 0, tieCount: 0, totalSteps: 0 } };
  return convertTb303ToPartSequence(ctx, pattern, steps.length, false);
}
