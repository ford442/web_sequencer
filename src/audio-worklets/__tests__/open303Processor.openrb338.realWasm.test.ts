import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resetHyphonNativeSessionForTests } from '../hyphonNativeSession';
import { resetOpenrb338HostForTests } from '../open303/openrb338Host';
import { OPENRB338_REST_EVENT } from '../open303/openrb338LiveVoice';
import { MessageEventSink } from '../../shared/rt/eventTransport';
import { VoiceEvent } from '../../shared/rt/hyphonNativeExports';

/**
 * #1729 acceptance: at a 44.1 kHz context the 303 worklet's output is the
 * verified reference render, bit for bit.
 *
 * The references are openrb-338's own engine (upstream orb-engine, native)
 * playing the scenarios `pnpm run verify:openrb338` writes to
 * openrb338/target/reference; tools/verify-wasm.mjs checks openrb338.wasm
 * against them through the bare C ABI. This test plays the same scenarios
 * through open303-processor instead — notes, params, rests and stops as the
 * main thread's EventBus records, Vintage / 2.0 as `set-303-model` — in
 * 128-frame blocks, with the real module and a fake hyphon_native.
 *
 * openrb338.wasm is GPL-3.0-only and opt-in, so it is not in the repository:
 * the suite is skipped unless `pnpm run verify:openrb338` has been run.
 */

const ROOT = resolve(__dirname, '../../..');
const WASM = join(ROOT, 'openrb338/pkg/openrb338.wasm');
const REF_DIR = join(ROOT, 'openrb338/target/reference');
const available = existsSync(WASM) && existsSync(join(REF_DIR, 'manifest.json'));

const BLOCK = 128;

type Kind = 'on' | 'off' | 'param' | 'rest' | 'alloff' | 'mode';
type ScriptEvent = [frame: number, kind: Kind, a: number, b: number];
interface Scenario {
  name: string;
  mode: number;
  frames: number;
}

class FakePort {
  onmessage: ((e: MessageEvent) => unknown) | null = null;
  readonly posted: Array<{ type: string; data?: Record<string, unknown> }> = [];
  postMessage(msg: { type: string; data?: Record<string, unknown> }) {
    this.posted.push({ type: msg.type, data: msg.data ? { ...msg.data } : undefined });
  }
  addEventListener() {}
  removeEventListener() {}
  deliver(data: unknown) {
    return this.onmessage?.({ data } as MessageEvent);
  }
}

type Voice = {
  port: FakePort;
  process: (inputs: Float32Array[][], outputs: Float32Array[][], params: Record<string, Float32Array>) => boolean;
};
type VoiceCtor = new () => Voice;
const registered = new Map<string, VoiceCtor>();

const g = globalThis as unknown as {
  currentFrame?: number;
  sampleRate?: number;
  AudioWorkletProcessor?: new () => { port: FakePort };
  registerProcessor?: (name: string, ctor: VoiceCtor) => void;
};

const modelFor = (mode: number) => (mode === 0 ? 'openrb338-vintage' : 'openrb338-2.0');

describe.skipIf(!available)('open303-processor + openrb338.wasm == openrb-338 reference renders (#1729)', () => {
  const RealMemory = WebAssembly.Memory;
  const realInstantiate = WebAssembly.instantiate.bind(WebAssembly);
  let module: WebAssembly.Module;
  let manifest: Scenario[];
  let rbMemory: WebAssembly.Memory | null;

  beforeAll(async () => {
    g.AudioWorkletProcessor = class {
      readonly port = new FakePort();
    };
    g.registerProcessor = (name, ctor) => registered.set(name, ctor);
    g.sampleRate = 44100;
    await import('../open303-processor');
    module = await WebAssembly.compile(readFileSync(WASM));
    manifest = JSON.parse(readFileSync(join(REF_DIR, 'manifest.json'), 'utf8')) as Scenario[];
  });

  afterAll(() => {
    delete g.currentFrame;
    delete g.sampleRate;
  });

  beforeEach(() => {
    resetHyphonNativeSessionForTests();
    resetOpenrb338HostForTests();
    rbMemory = null;
    let memory: WebAssembly.Memory;
    vi.spyOn(WebAssembly, 'Memory').mockImplementation(function (desc: WebAssembly.MemoryDescriptor) {
      memory = new RealMemory({ initial: 1, maximum: 4, shared: desc.shared });
      return memory;
    } as unknown as typeof WebAssembly.Memory);
    // supportsOpenrb338 checks `memory instanceof WebAssembly.Memory`.
    (WebAssembly.Memory as unknown as { prototype: object }).prototype = RealMemory.prototype;
    vi.spyOn(WebAssembly, 'compile').mockResolvedValue({} as WebAssembly.Module);
    vi.spyOn(WebAssembly.Module, 'imports').mockReturnValue([{ module: 'a', name: 'a', kind: 'memory' }]);
    vi.spyOn(WebAssembly, 'instantiate').mockImplementation(((m: WebAssembly.Module, imports: WebAssembly.Imports) => {
      if (m === module || m instanceof WebAssembly.Module) {
        return (realInstantiate(m, imports) as unknown as Promise<WebAssembly.Instance>).then((instance) => {
          rbMemory = instance.exports.memory as WebAssembly.Memory;
          return instance;
        });
      }
      // A minimal hyphon_native: the open303 voice exists (and stays idle).
      const ok = () => 1;
      const exports = {
        memory: (imports as { a: { a: WebAssembly.Memory } }).a.a,
        malloc: () => 1024,
        free: () => {},
        __wasm_call_ctors: () => {},
        open303_create: () => 1,
        open303_destroy: () => {},
        open303_init: ok,
        open303_push_event: ok,
        open303_cancel_notes: () => {},
        open303_flush: () => {},
        open303_all_notes_off: () => {},
        open303_set_param: () => {},
        open303_render: () => 4096,
      };
      return Promise.resolve({ exports } as unknown as WebAssembly.Instance);
    }) as unknown as typeof WebAssembly.instantiate);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetHyphonNativeSessionForTests();
    resetOpenrb338HostForTests();
  });

  /** Play `events` through a fresh processor at `rate`; returns the left channel. */
  async function playThroughWorklet(sc: Scenario, events: ScriptEvent[], rate: number) {
    g.sampleRate = rate;
    const posted: unknown[] = [];
    const sink = new MessageEventSink({ postMessage: (m) => posted.push(m) }, 256);
    const voice = new (registered.get('open303-processor')!)();
    await voice.port.deliver({
      type: 'init-wasm',
      data: { wasmBytes: new ArrayBuffer(8), sampleRate: rate, isThreaded: true, memoryPages: 512, exportMap: {}, events: sink.transport },
    });
    await voice.port.deliver({ type: 'init-openrb338', data: { module } });
    await voice.port.deliver({ type: 'set-303-model', data: { model: modelFor(sc.mode), engine: 'openrb338' } });
    const types = () => voice.port.posted.map((m) => m.type);
    expect(types()).toContain('openrb338-ready');
    expect(types()).not.toContain('openrb338-unavailable');
    const memoryBytes = rbMemory!.buffer.byteLength;

    const scale = rate / 44100;
    const evs = events.map(([f, kind, a, b]) => [Math.round(f * scale), kind, a, b] as ScriptEvent);
    const total = Math.floor(sc.frames * scale);
    const out = new Float32Array(total);
    let pos = 0;
    let next = 0;
    while (pos < total) {
      // Blocks of 128, cut where a mode switch is due (it lands on a block's first frame).
      let end = Math.min(pos + BLOCK, total);
      for (let k = next; k < evs.length && evs[k][0] < end; k++) {
        if (evs[k][1] === 'mode' && evs[k][0] > pos) end = evs[k][0];
      }
      // This block's events, in script order: records, or the voice switch.
      while (next < evs.length && evs[next][0] < end) {
        const [frame, kind, a, b] = evs[next++];
        if (kind === 'mode') {
          expect(frame).toBe(pos);
          // Records before it on this frame are applied first, at block start.
          expect(evs[next]?.[0] === frame).toBe(false);
          sink.flush();
          for (const m of posted.splice(0)) await voice.port.deliver(m);
          await voice.port.deliver({ type: 'set-303-model', data: { model: modelFor(a), engine: 'openrb338' } });
          continue;
        }
        const type = {
          on: VoiceEvent.NoteOn,
          off: VoiceEvent.NoteOff,
          param: VoiceEvent.Param,
          alloff: VoiceEvent.AllNotesOff,
          rest: OPENRB338_REST_EVENT,
        }[kind];
        expect(sink.push(frame, type, a, b)).toBe(true);
      }
      sink.flush();
      for (const m of posted.splice(0)) await voice.port.deliver(m);
      g.currentFrame = pos;
      const left = new Float32Array(end - pos);
      const right = new Float32Array(end - pos);
      voice.process([], [[left, right]], {});
      out.set(left, pos);
      expect(right).toEqual(left);
      pos = end;
    }
    // The render path never grew the module's memory.
    expect(rbMemory!.buffer.byteLength).toBe(memoryBytes);
    expect(types()).not.toContain('openrb338-unavailable');
    const ready = voice.port.posted.find((m) => m.type === 'openrb338-ready');
    await voice.port.deliver({ type: 'dispose' });
    return { out, bitExact: ready?.data?.bitExact };
  }

  function load(name: string) {
    const bytes = readFileSync(join(REF_DIR, `${name}.f32`));
    const ref = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    const events = JSON.parse(readFileSync(join(REF_DIR, `${name}.events.json`), 'utf8')) as ScriptEvent[];
    return { ref, events };
  }

  it('every scenario at 44.1 kHz, bit for bit', async () => {
    expect(manifest.length).toBeGreaterThanOrEqual(7);
    for (const sc of manifest) {
      const { ref, events } = load(sc.name);
      const { out, bitExact } = await playThroughWorklet(sc, events, 44100);
      expect(bitExact, sc.name).toBe(true);
      const got = new Uint32Array(out.buffer);
      const want = new Uint32Array(ref.buffer);
      const diff = got.findIndex((v, i) => v !== want[i]);
      expect({ scenario: sc.name, firstDifferentSample: diff }).toEqual({ scenario: sc.name, firstDifferentSample: -1 });
      expect(got.length).toBe(want.length);
    }
  });

  it('at 48 kHz the module resamples: not bit-exact, same level', async () => {
    const sc = manifest.find((s) => s.name === 'v2_acid') ?? manifest[0];
    const { ref, events } = load(sc.name);
    const { out, bitExact } = await playThroughWorklet(sc, events, 48000);
    expect(bitExact).toBe(false);
    const rms = (a: Float32Array) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
    expect(out.every(Number.isFinite)).toBe(true);
    expect(Math.abs(20 * Math.log10(rms(out) / rms(ref)))).toBeLessThan(0.5);
  });
});
