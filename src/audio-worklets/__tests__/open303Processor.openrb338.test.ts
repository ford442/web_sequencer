import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { resetHyphonNativeSessionForTests } from '../hyphonNativeSession';
import { resetOpenrb338HostForTests } from '../open303/openrb338Host';
import { MessageEventSink } from '../../shared/rt/eventTransport';
import { VoiceEvent } from '../../shared/rt/hyphonNativeExports';
import { OPENRB338_UNAVAILABLE_REASON } from '../openrb338';
import { OPENRB338_REST_EVENT } from '../open303/openrb338LiveVoice';

/**
 * #1729: the 303 worklet instantiates openrb338.wasm (posted by the main
 * thread as `init-openrb338`) and plays the openrb-338 voice through it.
 *
 * hyphon_native is faked as in open303Processor.noteTiming.test.ts; the
 * openrb module is a stub with the Openrb338Exports ABI that records every
 * call and renders a ramp, so the tests see exactly which calls the worklet
 * makes, in which order, and where a block is split. The real module is
 * checked against the reference renders in open303Processor.openrb338.realWasm.test.ts.
 */

const SAMPLE_RATE = 48000;
const BLOCK = 128;
const OPEN303 = 1;

class FakePort {
  onmessage: ((e: MessageEvent) => unknown) | null = null;
  readonly posted: Array<{ type: string; data?: Record<string, unknown> }> = [];
  postMessage(msg: { type: string; data?: Record<string, unknown> }) {
    // Copy: the worklet reuses its message objects.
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

type Call = { fn: string; args: number[] };

const g = globalThis as unknown as {
  currentFrame?: number;
  sampleRate?: number;
  AudioWorkletProcessor?: new () => { port: FakePort };
  registerProcessor?: (name: string, ctor: VoiceCtor) => void;
};

/** A real (empty) module object: the worklet checks `instanceof WebAssembly.Module`. */
const RealModule = WebAssembly.Module;
const RealMemory = WebAssembly.Memory;
const openrbModule = new RealModule(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));

/** How the stub openrb module behaves in one test. */
interface StubOptions {
  abiVersion: number;
  instantiateError: Error | null;
  createReturns: number | null;
  renderThrows: boolean;
  rest: boolean;
  bitExactProbe: boolean;
}

beforeAll(async () => {
  g.AudioWorkletProcessor = class {
    readonly port = new FakePort();
  };
  g.registerProcessor = (name, ctor) => registered.set(name, ctor);
  g.sampleRate = SAMPLE_RATE;
  await import('../open303-processor');
});

afterAll(() => {
  delete g.currentFrame;
  delete g.sampleRate;
});

describe('open303-processor plays openrb-338 through openrb338.wasm (#1729)', () => {
  let native: Call[];
  let rb: Call[];
  let opts: StubOptions;
  let openrbInstantiations: number;
  let voice: Voice;
  let rbMemory: WebAssembly.Memory;

  const rbNamed = (fn: string) => rb.filter((c) => c.fn === fn);
  const rbTrace = () => rb.map((c) => `${c.fn}(${c.args.join(',')})`);
  const types = (v: Voice = voice) => v.port.posted.map((m) => m.type);
  const send = (type: string, data?: Record<string, unknown>, v: Voice = voice) => v.port.deliver({ type, data });

  function render(frame: number, v: Voice = voice, frames = BLOCK) {
    g.currentFrame = frame;
    const out = [new Float32Array(frames), new Float32Array(frames)];
    expect(() => v.process([], [out], {})).not.toThrow();
    return out;
  }

  /** The stub's openrb303_* exports. Handle h renders h * 1000 + its running sample count. */
  function stubExports() {
    let nextHandle = 1;
    const rendered = new Map<number, number>();
    const rec = (fn: string) => (...args: number[]) => {
      rb.push({ fn, args });
    };
    const exports: Record<string, unknown> = {
      memory: rbMemory,
      openrb303_abi_version: () => opts.abiVersion,
      openrb303_create: (sr: number, mode: number) => {
        rb.push({ fn: 'create', args: [sr, mode] });
        return opts.createReturns ?? nextHandle++;
      },
      openrb303_destroy: rec('destroy'),
      openrb303_set_mode: rec('set_mode'),
      openrb303_set_param: (h: number, id: number, v: number) => rb.push({ fn: 'set_param', args: [h, id, Math.fround(v)] }),
      openrb303_note_on: rec('note_on'),
      openrb303_note_off: rec('note_off'),
      openrb303_all_notes_off: rec('all_notes_off'),
      openrb303_buffer: (h: number, max: number) => {
        rb.push({ fn: 'buffer', args: [h, max] });
        return h * 8192;
      },
      openrb303_render: (h: number, n: number) => {
        rb.push({ fn: 'render', args: [h, n] });
        if (opts.renderThrows) throw new WebAssembly.RuntimeError('unreachable');
        const start = rendered.get(h) ?? 0;
        const view = new Float32Array(rbMemory.buffer, h * 8192, n);
        for (let i = 0; i < n; i++) view[i] = h * 1000 + start + i;
        rendered.set(h, start + n);
      },
    };
    if (opts.rest) exports.openrb303_rest = rec('rest');
    if (opts.bitExactProbe) exports.openrb303_is_bit_exact = () => 0;
    return exports;
  }

  async function newVoice(): Promise<Voice> {
    const v = new (registered.get('open303-processor')!)();
    await v.port.deliver({
      type: 'init-wasm',
      data: { wasmBytes: new ArrayBuffer(8), sampleRate: SAMPLE_RATE, isThreaded: true, memoryPages: 512, exportMap: {} },
    });
    expect(types(v)).toContain('ready');
    return v;
  }

  beforeEach(async () => {
    resetHyphonNativeSessionForTests();
    resetOpenrb338HostForTests();
    native = [];
    rb = [];
    openrbInstantiations = 0;
    opts = { abiVersion: 1, instantiateError: null, createReturns: null, renderThrows: false, rest: true, bitExactProbe: true };
    rbMemory = new RealMemory({ initial: 4 });

    let memory: WebAssembly.Memory;
    // A function, not an arrow: the session constructs it with `new`.
    vi.spyOn(WebAssembly, 'Memory').mockImplementation(function (desc: WebAssembly.MemoryDescriptor) {
      memory = new RealMemory({ initial: 1, maximum: 4, shared: desc.shared });
      return memory;
    } as unknown as typeof WebAssembly.Memory);
    // supportsOpenrb338 checks `memory instanceof WebAssembly.Memory`, which
    // reads the spy's prototype: point it at the real one.
    (WebAssembly.Memory as unknown as { prototype: object }).prototype = RealMemory.prototype;
    vi.spyOn(WebAssembly, 'compile').mockResolvedValue({} as WebAssembly.Module);
    vi.spyOn(WebAssembly.Module, 'imports').mockReturnValue([{ module: 'a', name: 'a', kind: 'memory' }]);
    vi.spyOn(WebAssembly, 'instantiate').mockImplementation(((m: WebAssembly.Module, imports: WebAssembly.Imports) => {
      if (m === openrbModule || m instanceof RealModule) {
        openrbInstantiations++;
        if (opts.instantiateError) return Promise.reject(opts.instantiateError);
        // Given a Module, instantiate resolves to the Instance itself.
        return Promise.resolve({ exports: stubExports() } as unknown as WebAssembly.Instance);
      }
      const record = (fn: string) => (h: number, ...args: number[]) => {
        native.push({ fn: `${fn}:${h}`, args });
        return 1;
      };
      const voiceApi = (api: string, handle: number) => ({
        [`${api}_create`]: () => handle,
        [`${api}_destroy`]: () => {},
        [`${api}_init`]: () => 1,
        [`${api}_push_event`]: record(`${api}_push_event`),
        [`${api}_cancel_notes`]: record(`${api}_cancel_notes`),
        [`${api}_flush`]: record(`${api}_flush`),
        [`${api}_all_notes_off`]: record(`${api}_all_notes_off`),
        [`${api}_set_param`]: record(`${api}_set_param`),
        [`${api}_render`]: (h: number, blockStart: number, frames: number) => {
          native.push({ fn: `${api}_render:${h}`, args: [blockStart, frames] });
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
        ...voiceApi('open303', OPEN303),
        ...voiceApi('jc303', 2),
      };
      return Promise.resolve({ exports } as unknown as WebAssembly.Instance);
    }) as unknown as typeof WebAssembly.instantiate);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    voice = await newVoice();
    native = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetHyphonNativeSessionForTests();
    resetOpenrb338HostForTests();
  });

  async function selectOpenrb(model = 'openrb338-2.0', v: Voice = voice) {
    await send('init-openrb338', { module: openrbModule }, v);
    await send('set-303-model', { model, engine: 'openrb338' }, v);
  }

  it('creates one voice at the context rate in the selected mode, with its render buffer', async () => {
    await selectOpenrb('openrb338-vintage');
    expect(rbTrace()).toEqual(['create(48000,0)', 'buffer(1,1024)']);
    expect(types()).not.toContain('openrb338-unavailable');
    const changed = voice.port.posted.find((m) => m.type === 'model-changed');
    expect(changed?.data).toEqual({ model: 'openrb338-vintage', engine: 'openrb338' });
    const ready = voice.port.posted.find((m) => m.type === 'openrb338-ready');
    expect(ready?.data).toEqual({ model: 'openrb338-vintage', bitExact: false, rest: true, sampleRate: SAMPLE_RATE });
  });

  it('renders through the module, split at each event frame, and hyphon_native renders nothing', async () => {
    await selectOpenrb();
    // The switch quieted open303 (cancel, flush, release), as any engine switch does.
    expect(native.map((c) => c.fn)).toEqual(['open303_cancel_notes:1', 'open303_flush:1', 'open303_all_notes_off:1']);
    rb = [];
    native = [];
    send('noteOn', { note: 36, velocity: 100, audioTime: 48050 / SAMPLE_RATE });
    expect(rb).toEqual([]); // scheduled, not applied on arrival
    const [left, right] = render(48000);
    expect(rbTrace()).toEqual(['render(1,50)', 'note_on(1,36,100)', 'render(1,78)']);
    expect(native).toEqual([]);
    // The ramp comes out unscaled (OUTPUT_GAIN 1) on both channels.
    expect(left[0]).toBe(1000);
    expect(left[127]).toBe(1127);
    expect(right[50]).toBe(1050);
  });

  it('a late event lands on the first frame; one past the block waits for its own', async () => {
    await selectOpenrb();
    rb = [];
    send('noteOn', { note: 40, velocity: 90 }); // live keyboard: frame 0 = next block
    send('noteOff', { note: 40, audioTime: (96000 + 200) / SAMPLE_RATE });
    render(96000);
    expect(rbTrace()).toEqual(['note_on(1,40,90)', 'render(1,128)']);
    rb = [];
    render(96128);
    expect(rbTrace()).toEqual(['render(1,72)', 'note_off(1,40)', 'render(1,56)']);
  });

  it('keeps slide and accent as the module defines them: overlapping notes in frame order, velocity as sent', async () => {
    await selectOpenrb();
    rb = [];
    const at = (f: number) => (48000 + f) / SAMPLE_RATE;
    // A slide: the next noteOn arrives while 36 is held; its noteOff is posted first.
    send('noteOn', { note: 36, velocity: 127, audioTime: at(10) }); // accent (> 100)
    send('noteOff', { note: 36, audioTime: at(40) });
    send('noteOn', { note: 43, velocity: 64, audioTime: at(30) }); // slides from 36
    send('noteOff', { note: 43, audioTime: at(100) });
    render(48000);
    expect(rbTrace()).toEqual([
      'render(1,10)', 'note_on(1,36,127)',
      'render(1,20)', 'note_on(1,43,64)',
      'render(1,10)', 'note_off(1,36)',
      'render(1,60)', 'note_off(1,43)',
      'render(1,28)',
    ]);
  });

  it('params reach the rendered openrb voice on their frame, idle voices at once, and a later voice starts in sync', async () => {
    send('param', { func: 'jc303_setCutoff', value: 0.25 });
    send('param', { func: 'jc303_setFilterMode', value: 1 });
    await selectOpenrb();
    // Replayed at create, in id order (filter mode is the module's to ignore).
    expect(rbTrace()).toEqual(['create(48000,1)', 'buffer(1,1024)', 'set_param(1,2,0.25)', 'set_param(1,8,1)']);

    rb = [];
    native = [];
    send('param', { func: 'jc303_setResonance', value: 0.5, audioTime: (48000 + 64) / SAMPLE_RATE });
    expect(native.map((c) => c.fn)).toEqual(['open303_set_param:1', 'jc303_set_param:2']); // idle: now
    expect(rb).toEqual([]);
    render(48000);
    expect(rbTrace()).toEqual(['render(1,64)', 'set_param(1,3,0.5)', 'render(1,64)']);
  });

  it('Vintage ↔ 2.0 switches the mode on the same handle: no reset, no dropped notes', async () => {
    await selectOpenrb('openrb338-vintage');
    send('noteOn', { note: 36, velocity: 100, audioTime: (48000 + 20) / SAMPLE_RATE });
    rb = [];
    await send('set-303-model', { model: 'openrb338-2.0', engine: 'openrb338' });
    expect(rb).toEqual([]); // on the next block's first frame
    render(48000);
    expect(rbTrace()).toEqual(['set_mode(1,1)', 'render(1,20)', 'note_on(1,36,100)', 'render(1,108)']);
    expect(rbNamed('create')).toHaveLength(0);
    expect(types().filter((t) => t === 'openrb338-unavailable')).toEqual([]);
  });

  it('a mode switch lands after the notes already queued for that first frame', async () => {
    await selectOpenrb('openrb338-2.0');
    send('noteOn', { note: 36, velocity: 100, audioTime: 1.0 }); // frame 48000
    await send('set-303-model', { model: 'openrb338-vintage', engine: 'openrb338' });
    rb = [];
    render(48000);
    expect(rbTrace()).toEqual(['note_on(1,36,100)', 'set_mode(1,0)', 'render(1,128)']);
  });

  it('switching to another voice quiets and destroys the handle; notes then go to open303', async () => {
    await selectOpenrb();
    send('noteOn', { note: 36, velocity: 100, audioTime: 2.0 });
    send('param', { func: 'jc303_setDecay', value: 0.75, audioTime: 2.0 });
    rb = [];
    await send('set-303-model', { model: 'stock-open303', engine: 'open303' });
    // The pending note goes, the pending param lands, the voice releases, then it is freed.
    expect(rbTrace()).toEqual(['set_param(1,5,0.75)', 'all_notes_off(1)', 'destroy(1)']);

    rb = [];
    native = [];
    send('noteOn', { note: 40, velocity: 100, audioTime: 1.2 });
    render(57600);
    expect(rb).toEqual([]);
    expect(native.map((c) => c.fn)).toEqual(['open303_push_event:1', 'open303_render:1']);

    // Selecting it again makes a fresh handle on the same instance.
    await send('set-303-model', { model: 'openrb338-vintage', engine: 'openrb338' });
    expect(rbNamed('create')).toEqual([{ fn: 'create', args: [SAMPLE_RATE, 0] }]);
    expect(openrbInstantiations).toBe(1);
  });

  it('dispose destroys the handle', async () => {
    await selectOpenrb();
    rb = [];
    await send('dispose');
    expect(rbTrace()).toEqual(['destroy(1)']);
  });

  it('a stop cancels the scheduled notes and releases at the next block; params stay', async () => {
    await selectOpenrb();
    send('noteOn', { note: 38, velocity: 100, audioTime: 1.01 });
    send('param', { func: 'jc303_setCutoff', value: 0.5, audioTime: 1.01 });
    send('allNotesOff');
    rb = [];
    render(48000);
    expect(rbTrace()).toEqual(['all_notes_off(1)', 'render(1,128)']);
    rb = [];
    render(48384);
    expect(rbTrace()).toEqual(['render(1,96)', 'set_param(1,2,0.5)', 'render(1,32)']);
  });

  it('a rest step plays through the optional openrb303_rest, and only when the module has it', async () => {
    await selectOpenrb();
    rb = [];
    send('rest', { note: 41, velocity: 80, audioTime: (48000 + 16) / SAMPLE_RATE });
    render(48000);
    expect(rbTrace()).toEqual(['render(1,16)', 'rest(1,41,80)', 'render(1,112)']);
  });

  it('a module without openrb303_rest ignores rest steps', async () => {
    opts.rest = false;
    await selectOpenrb();
    rb = [];
    send('rest', { note: 41, velocity: 80, audioTime: (48000 + 16) / SAMPLE_RATE });
    render(48000);
    expect(rbTrace()).toEqual(['render(1,128)']);
  });

  it('records from the bus are routed to the openrb voice, a cancel dropping the notes before it', async () => {
    const posted: unknown[] = [];
    const sink = new MessageEventSink({ postMessage: (m) => posted.push(m) }, 32);
    const bus = new (registered.get('open303-processor')!)();
    await bus.port.deliver({
      type: 'init-wasm',
      data: { wasmBytes: new ArrayBuffer(8), sampleRate: SAMPLE_RATE, isThreaded: true, memoryPages: 512, exportMap: {}, events: sink.transport },
    });
    await selectOpenrb('openrb338-2.0', bus);
    rb = [];
    sink.push(48010, VoiceEvent.NoteOn, 36, 100);
    sink.push(0, VoiceEvent.CancelNotes, 0, 0);
    sink.push(0, VoiceEvent.AllNotesOff, 0, 0);
    sink.push(48020, VoiceEvent.NoteOn, 38, 90);
    sink.push(48020, VoiceEvent.Param, 4, 0.5);
    sink.push(48100, OPENRB338_REST_EVENT, 41, 70); // a rest step, as a record
    sink.flush();
    for (const m of posted.splice(0)) await bus.port.deliver(m);
    render(48000, bus);
    expect(rbTrace()).toEqual([
      'all_notes_off(1)',
      'render(1,20)', 'note_on(1,38,90)', 'set_param(1,4,0.5)',
      'render(1,80)', 'rest(1,41,70)',
      'render(1,28)',
    ]);
  });

  it('init-openrb338 still loading when the voice is picked: the voice plays once the module is up', async () => {
    const init = send('init-openrb338', { module: openrbModule });
    await send('set-303-model', { model: 'openrb338-2.0', engine: 'openrb338' });
    expect(rbNamed('create')).toHaveLength(0);
    await init;
    expect(rbNamed('create')).toEqual([{ fn: 'create', args: [SAMPLE_RATE, 1] }]);
    expect(types()).not.toContain('openrb338-unavailable');
    expect(voice.port.posted.find((m) => m.type === 'model-changed')?.data?.engine).toBe('openrb338');
  });

  it('two 303 parts share one instance, each with its own handle', async () => {
    const second = await newVoice();
    await selectOpenrb('openrb338-vintage');
    await selectOpenrb('openrb338-2.0', second);
    expect(openrbInstantiations).toBe(1);
    expect(rbNamed('create').map((c) => c.args)).toEqual([[SAMPLE_RATE, 0], [SAMPLE_RATE, 1]]);
    rb = [];
    render(0);
    render(0, second);
    expect(rbTrace()).toEqual(['render(1,128)', 'render(2,128)']);
    rb = [];
    await send('dispose', undefined, second);
    expect(rbTrace()).toEqual(['destroy(2)']);
    render(128);
    expect(rbTrace()).toEqual(['destroy(2)', 'render(1,128)']);
  });

  describe('without a usable module the voice plays stock open303 and says why', () => {
    function unavailable() {
      const msg = voice.port.posted.find((m) => m.type === 'openrb338-unavailable');
      expect(msg?.data?.model).toBe('openrb338-2.0');
      expect(msg?.data?.fallbackModel).toBe('stock-open303');
      return String(msg?.data?.reason);
    }

    function playsStock() {
      native = [];
      send('noteOn', { note: 40, velocity: 100, audioTime: 1.2 });
      render(57600);
      expect(native.map((c) => c.fn)).toEqual(['open303_push_event:1', 'open303_render:1']);
    }

    it('no module posted: today\'s reason, unchanged', async () => {
      await send('set-303-model', { model: 'openrb338-2.0', engine: 'openrb338' });
      expect(unavailable()).toBe(OPENRB338_UNAVAILABLE_REASON);
      expect(openrbInstantiations).toBe(0);
      playsStock();
    });

    it('ABI mismatch', async () => {
      opts.abiVersion = 2;
      await selectOpenrb();
      expect(unavailable()).toBe("openrb338.wasm ABI 2 does not match the worklet's ABI 1");
      expect(rbNamed('create')).toHaveLength(0);
      playsStock();
    });

    it('instantiate failure', async () => {
      opts.instantiateError = new WebAssembly.LinkError('import object field missing');
      await selectOpenrb();
      expect(unavailable()).toBe('openrb338.wasm failed to instantiate: import object field missing');
      playsStock();
    });

    it('a failed load is retried by the next init-openrb338', async () => {
      opts.instantiateError = new Error('boom');
      await selectOpenrb();
      opts.instantiateError = null;
      voice.port.posted.length = 0;
      await selectOpenrb();
      expect(types()).not.toContain('openrb338-unavailable');
      expect(openrbInstantiations).toBe(2);
    });

    it('openrb303_create refuses (all 16 voices in use)', async () => {
      opts.createReturns = 0;
      await selectOpenrb();
      expect(unavailable()).toMatch(/^openrb303_create\(48000, v2\) returned 0/);
      playsStock();
    });

    it('a trap while rendering: the block is silent, process() does not throw, the part steps down', async () => {
      await selectOpenrb();
      opts.renderThrows = true;
      send('noteOn', { note: 36, velocity: 100 });
      const [left] = render(48000);
      expect(Array.from(left).every((s) => s === 0)).toBe(true);
      expect(unavailable()).toBe('openrb338.wasm trapped: unreachable');
      playsStock();
      // A poisoned instance is never called again, not even to destroy.
      rb = [];
      await send('set-303-model', { model: 'openrb338-2.0', engine: 'openrb338' });
      expect(rb).toEqual([]);
      expect(types().filter((t) => t === 'openrb338-unavailable')).toHaveLength(2);
    });
  });
});
