import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetHyphonNativeSessionForTests } from '../hyphonNativeSession';
import {
  OPENRB338_ABI_VERSION,
  OPENRB338_MODE_IDS,
  OPENRB338_REST_ARG,
  OPENRB338_SLIDE_ARG,
  OPENRB338_UNAVAILABLE_REASON,
  type Openrb338Exports,
} from '../openrb338';
import { EventBus } from '../../audio/controlPlane/EventBus';
import { VoiceEventRoute } from '../../audio/controlPlane/VoiceEventRoute';
import {
  parseTb303DeviceChunk,
  TB303_CHUNK_PAYLOAD_SIZE,
  TB303_FLAG_ACCENT,
  TB303_FLAG_NOTE,
  TB303_FLAG_TRANSPOSE_UP,
  TB303_PATTERN_DATA_OFFSET,
} from '../../importers/rbs/devlLayout';
import { convertTb303ToPartSequence } from '../../importers/rbs/importer/patternConversion';
import type { RbsImportOptions } from '../../importers/rbs/types';
import type { PartSequence } from '../../types';
import { noteToMidi } from '../../utils/musicTheory';
import { restStepAt } from '../../utils/restSteps';
import { instantiateOpenrb338 as referenceInstance, renderOpenrb338 } from '../../audio/offline/compare303/openrb338Voice';
import { ACCENT_VELOCITY, NORMAL_VELOCITY, PARAM, sortEvents, type Voice303Script } from '../../audio/offline/compare303/script';

/**
 * #1729: open303-processor plays the openrb-338 voice from the module the
 * main thread posts (`init-openrb338`).
 *
 * The first block runs against a stub module and pins down the worklet's
 * half: instantiation and ABI checks, one handle per part, mode switches,
 * destroy on switch-away and dispose, notes / slide / accent / params on
 * their frames. The second drives the real `openrb338.wasm` (when built:
 * `pnpm run build:wasm:openrb338`) through the processor at 44.1 kHz and
 * checks the output equals the verified offline reference render, bit for bit.
 */

const OPEN303 = 1;
const BLOCK = 128;
const ROOT = resolve(__dirname, '../../..');
const OPENRB_WASM = resolve(ROOT, 'openrb338/pkg/openrb338.wasm');

class FakePort {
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

/** A real, empty compiled module: `instanceof WebAssembly.Module` holds. */
function emptyModule(): WebAssembly.Module {
  return new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
}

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

/** The processor on a fake hyphon_native session at `rate`. */
async function bootProcessor(rate: number, events?: unknown): Promise<{ voice: Voice; calls: string[] }> {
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

function renderBlock(voice: Voice, frame: number): Float32Array[] {
  g.currentFrame = frame;
  const out = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  voice.process([], [out, [new Float32Array(BLOCK), new Float32Array(BLOCK)]], {});
  return out;
}

describe('open303-processor openrb-338 voice (stub module)', () => {
  let voice: Voice;
  let calls: string[];
  let abi: number;
  let x: Record<string, ReturnType<typeof vi.fn>>;
  let stubMemory: WebAssembly.Memory;
  const send = (type: string, data?: Record<string, unknown>) => voice.port.deliver({ type, data });
  const posted = (type: string) => voice.port.posted.filter((m) => m.type === type);

  beforeEach(async () => {
    ({ voice, calls } = await bootProcessor(48000));
    abi = OPENRB338_ABI_VERSION;
    stubMemory = new WebAssembly.Memory({ initial: 1 });
    let next = 0;
    x = {
      openrb303_abi_version: vi.fn(() => abi),
      openrb303_create: vi.fn(() => ++next),
      openrb303_destroy: vi.fn(),
      openrb303_set_mode: vi.fn(),
      openrb303_set_param: vi.fn(),
      openrb303_note_on: vi.fn(),
      openrb303_note_off: vi.fn(),
      openrb303_all_notes_off: vi.fn(),
      openrb303_buffer: vi.fn((h: number) => 1024 * h),
      openrb303_render: vi.fn((h: number, frames: number) => {
        new Float32Array(stubMemory.buffer, 1024 * h, frames).fill(0.25);
      }),
    };
    const exports = { memory: stubMemory, ...x };
    vi.spyOn(WebAssembly, 'Instance').mockImplementation(function () {
      return { exports };
    } as unknown as typeof WebAssembly.Instance);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetHyphonNativeSessionForTests();
  });

  it('without a module it reports the main thread\'s reason and plays stock', () => {
    send('init-openrb338', { module: null, reason: 'openrb338.wasm could not be fetched (HTTP 404)' });
    send('set-303-model', { model: 'openrb338-vintage', engine: 'openrb338' });
    expect(posted('openrb338-unavailable')[0]?.data).toMatchObject({
      model: 'openrb338-vintage',
      reason: 'openrb338.wasm could not be fetched (HTTP 404)',
      fallbackModel: 'stock-open303',
    });
    expect(posted('model-changed').at(-1)?.data).toMatchObject({ engine: 'open303' });
  });

  it('never posted a module: the not-bundled reason', () => {
    send('set-303-model', { model: 'openrb338-2.0', engine: 'openrb338' });
    expect(posted('openrb338-unavailable')[0]?.data?.reason).toBe(OPENRB338_UNAVAILABLE_REASON);
  });

  it('an ABI mismatch stays on stock with a specific reason', () => {
    abi = 99;
    send('init-openrb338', { module: emptyModule() });
    send('set-303-model', { model: 'openrb338-2.0', engine: 'openrb338' });
    expect(posted('openrb338-unavailable')[0]?.data?.reason).toMatch(/ABI mismatch \(module 99, worklet speaks 1\)/);
    expect(x.openrb303_create).not.toHaveBeenCalled();
  });

  it('an instantiate failure stays on stock with a specific reason', () => {
    vi.mocked(WebAssembly.Instance).mockImplementation(function () {
      throw new Error('out of memory');
    } as unknown as typeof WebAssembly.Instance);
    send('init-openrb338', { module: emptyModule() });
    send('set-303-model', { model: 'openrb338-vintage', engine: 'openrb338' });
    expect(posted('openrb338-unavailable')[0]?.data?.reason).toMatch(/failed to instantiate \(out of memory\)/);
  });

  it('plays the module: one voice, notes / slide / accent / params on their frames', () => {
    send('init-openrb338', { module: emptyModule() });
    send('set-303-model', { model: 'openrb338-2.0', engine: 'openrb338' });
    expect(posted('openrb338-unavailable')).toEqual([]);
    expect(posted('model-changed').at(-1)?.data).toEqual({ model: 'openrb338-2.0', engine: 'openrb338' });
    expect(x.openrb303_create).toHaveBeenCalledWith(48000, OPENRB338_MODE_IDS.v2);
    expect(x.openrb303_buffer).toHaveBeenCalledTimes(1);

    // Block 0..127: a param at 10, a note at 40 whose gate playSynth closes at 100,
    // an accented slide into 43 at 100, and a stale note-off at 101.
    send('param', { func: 'jc303_setCutoff', value: 0.4, audioTime: 10 / 48000 });
    send('noteOn', { note: 36, velocity: NORMAL_VELOCITY, audioTime: 40 / 48000 });
    send('noteOff', { note: 36, audioTime: 100 / 48000 });
    send('noteOn', { note: 43, velocity: ACCENT_VELOCITY, audioTime: 100 / 48000, slide: true });
    send('noteOff', { note: 36, audioTime: 101 / 48000 });
    expect(x.openrb303_note_on).not.toHaveBeenCalled(); // queued, not applied on arrival
    const [left, right] = renderBlock(voice, 0);

    // Rendered in pieces cut at 10, 40, 100 and 101.
    expect(x.openrb303_render.mock.calls.map(([, n]) => n as number)).toEqual([10, 30, 60, 1, 27]);
    expect(x.openrb303_set_param).toHaveBeenCalledWith(1, PARAM.cutoff, expect.closeTo(0.4, 6));
    // The slide lands while 36 is held (the gate's note-off was dropped): legato, no note-off.
    expect(x.openrb303_note_on.mock.calls).toEqual([[1, 36, NORMAL_VELOCITY], [1, 43, ACCENT_VELOCITY]]);
    expect(x.openrb303_note_off).not.toHaveBeenCalled();
    expect(left[0]).toBe(0.25);
    expect(right[BLOCK - 1]).toBe(0.25);
    // No native 303 voice renders while openrb plays.
    expect(calls.filter((c) => c.endsWith('_render'))).toEqual([]);
  });

  it('a note-on over a held note without the slide flag retriggers (the native mono rule)', () => {
    send('init-openrb338', { module: emptyModule() });
    send('set-303-model', { model: 'openrb338-vintage', engine: 'openrb338' });
    send('noteOn', { note: 36, velocity: NORMAL_VELOCITY, audioTime: 10 / 48000 });
    send('noteOn', { note: 41, velocity: NORMAL_VELOCITY, audioTime: 60 / 48000 });
    renderBlock(voice, 0);
    const order = [...x.openrb303_note_on.mock.calls.map((c, i) => ({ c: `on ${c[1]}`, o: x.openrb303_note_on.mock.invocationCallOrder[i] })),
      ...x.openrb303_note_off.mock.calls.map((c, i) => ({ c: `off ${c[1]}`, o: x.openrb303_note_off.mock.invocationCallOrder[i] }))]
      .sort((a, b) => a.o - b.o).map((e) => e.c);
    expect(order).toEqual(['on 36', 'off 36', 'on 41']);
  });

  it('releases a note held for 8 s, on the frame the limit is reached', () => {
    send('init-openrb338', { module: emptyModule() });
    send('set-303-model', { model: 'openrb338-vintage', engine: 'openrb338' });
    send('noteOn', { note: 36, velocity: NORMAL_VELOCITY }); // live key, no note-off yet
    const limit = 8 * 48000;
    for (let frame = 0; frame < limit + 2 * BLOCK; frame += BLOCK) renderBlock(voice, frame);
    expect(x.openrb303_note_off).toHaveBeenCalledWith(1, 36);
    const rendered = x.openrb303_render.mock.calls.map(([, n]) => n as number);
    // The chunk boundary falls exactly on the limit.
    let total = 0;
    expect(rendered.some((n) => (total += n) === limit)).toBe(true);
  });

  it('Vintage ↔ 2.0 is a mode switch on the same voice, without dropping notes', () => {
    send('init-openrb338', { module: emptyModule() });
    send('set-303-model', { model: 'openrb338-vintage', engine: 'openrb338' });
    send('noteOn', { note: 36, velocity: NORMAL_VELOCITY, audioTime: 200 / 48000 });
    send('set-303-model', { model: 'openrb338-2.0', engine: 'openrb338' });
    expect(x.openrb303_create).toHaveBeenCalledTimes(1);
    expect(x.openrb303_set_mode).toHaveBeenCalledWith(1, OPENRB338_MODE_IDS.v2);
    expect(x.openrb303_all_notes_off).not.toHaveBeenCalled();
    renderBlock(voice, 128);
    renderBlock(voice, 256);
    expect(x.openrb303_note_on).toHaveBeenCalledWith(1, 36, NORMAL_VELOCITY);
  });

  it('switching away quiets and destroys the voice; switching back makes a new one', () => {
    send('init-openrb338', { module: emptyModule() });
    send('set-303-model', { model: 'openrb338-vintage', engine: 'openrb338' });
    send('param', { func: 'jc303_setDecay', value: 0.3, audioTime: 1 });
    send('noteOn', { note: 40, velocity: NORMAL_VELOCITY, audioTime: 1 });
    send('set-303-model', { model: 'stock-open303', engine: 'open303' });
    // The queued note is dropped, the queued param lands, the gate closes, the handle goes.
    expect(x.openrb303_note_on).not.toHaveBeenCalled();
    expect(x.openrb303_set_param).toHaveBeenCalledWith(1, PARAM.decay, expect.closeTo(0.3, 6));
    expect(x.openrb303_all_notes_off).toHaveBeenCalledWith(1);
    expect(x.openrb303_destroy).toHaveBeenCalledWith(1);

    calls.length = 0;
    send('noteOn', { note: 40, velocity: NORMAL_VELOCITY, audioTime: 2 });
    renderBlock(voice, 96000);
    expect(calls).toEqual(['open303_push_event', 'open303_render']);

    send('set-303-model', { model: 'openrb338-2.0', engine: 'openrb338' });
    expect(x.openrb303_create).toHaveBeenCalledTimes(2);
  });

  it('a stop cancels queued notes and releases on the next block', () => {
    send('init-openrb338', { module: emptyModule() });
    send('set-303-model', { model: 'openrb338-vintage', engine: 'openrb338' });
    send('noteOn', { note: 40, velocity: NORMAL_VELOCITY, audioTime: 1 });
    send('allNotesOff');
    renderBlock(voice, 0);
    expect(x.openrb303_note_on).not.toHaveBeenCalled();
    expect(x.openrb303_all_notes_off).toHaveBeenCalledTimes(1);
  });

  it('dispose destroys the handle', () => {
    send('init-openrb338', { module: emptyModule() });
    send('set-303-model', { model: 'openrb338-vintage', engine: 'openrb338' });
    send('dispose');
    expect(x.openrb303_destroy).toHaveBeenCalledWith(1);
  });

  it('a trap in render silences the block instead of throwing out of process()', () => {
    send('init-openrb338', { module: emptyModule() });
    send('set-303-model', { model: 'openrb338-vintage', engine: 'openrb338' });
    x.openrb303_render.mockImplementation(() => {
      throw new WebAssembly.RuntimeError('unreachable');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const [left] = renderBlock(voice, 0);
    expect(left.every((s) => s === 0)).toBe(true);
  });

  it('init-openrb338 and set-303-model wait for READY like the other configuration messages', async () => {
    resetHyphonNativeSessionForTests();
    const fresh = new (registered.get('open303-processor')!)();
    await fresh.port.deliver({ type: 'init-openrb338', data: { module: emptyModule() } });
    await fresh.port.deliver({ type: 'set-303-model', data: { model: 'openrb338-2.0', engine: 'openrb338' } });
    expect(x.openrb303_create).not.toHaveBeenCalled(); // queued until ready
  });
});

describe.skipIf(!existsSync(OPENRB_WASM))('open303-processor openrb-338 voice (real openrb338.wasm)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetHyphonNativeSessionForTests();
  });

  type Live303Event = Voice303Script['events'][number] & { slide?: boolean };
  const STEP = 0.125;
  const NOTES = [36, 36, 48, 39, 41, 36, 43, 36];
  /** Steps slid into. */
  const SLIDES = new Set([3, 6]);

  const common = (rate: number) => {
    const f = (sec: number) => Math.round(sec * rate);
    const events: Live303Event[] = [
      { frame: 0, kind: 'param', id: PARAM.cutoff, value: 0.35 },
      { frame: 0, kind: 'param', id: PARAM.resonance, value: 0.8 },
      { frame: 0, kind: 'param', id: PARAM.envMod, value: 0.6 },
      { frame: 0, kind: 'param', id: PARAM.decay, value: 0.4 },
      { frame: 0, kind: 'param', id: PARAM.accent, value: 0.9 },
      { frame: f(4 * STEP) + 300, kind: 'param', id: PARAM.cutoff, value: 0.7 },
      { frame: f(5 * STEP) + 50, kind: 'param', id: PARAM.waveform, value: 1 },
    ];
    const on = (i: number): Live303Event => ({
      frame: f(i * STEP) + 17, kind: 'on', note: NOTES[i],
      velocity: i % 3 === 1 ? ACCENT_VELOCITY : NORMAL_VELOCITY, slide: SLIDES.has(i),
    });
    return { f, events, on, totalFrames: Math.ceil(f(1.5) / BLOCK) * BLOCK };
  };

  /**
   * ReBirth's form, which the reference driver plays: half-step gates, the gate
   * before a slide stays open, the slide's note-on lands while it is held.
   */
  function rebirthForm(rate: number): { sampleRate: number; totalFrames: number; events: Live303Event[] } {
    const { f, events, on, totalFrames } = common(rate);
    NOTES.forEach((note, i) => {
      events.push(on(i));
      if (!SLIDES.has(i + 1)) events.push({ frame: f(i * STEP + STEP / 2) + 3, kind: 'off', note });
    });
    // A stop: the worklet applies allNotesOff at the next block start.
    events.push({ frame: Math.ceil(f(1.3) / BLOCK) * BLOCK, kind: 'alloff' });
    return { sampleRate: rate, totalFrames, events };
  }

  /**
   * What playSynth sends for full-length gates: every note but a slid-into
   * one gets a note-off at the end of its step — the same frame as the next
   * note-on, a slide included — and the slid-into note gets none.
   */
  function hyphonForm(rate: number) {
    const { f, events, on, totalFrames } = common(rate);
    NOTES.forEach((note, i) => {
      events.push(on(i));
      if (!SLIDES.has(i)) events.push({ frame: f((i + 1) * STEP) + 17, kind: 'off', note });
    });
    return { sampleRate: rate, totalFrames, events };
  }

  /** The ReBirth-form equivalent of hyphonForm, for the reference. */
  function hyphonFormReference(rate: number): Voice303Script {
    const { f, events, on, totalFrames } = common(rate);
    NOTES.forEach((note, i) => {
      events.push(on(i));
      if (!SLIDES.has(i + 1)) events.push({ frame: f((i + 1) * STEP) + 17, kind: 'off', note });
    });
    return { sampleRate: rate, totalFrames, events };
  }

  async function playLive(model: 'openrb338-vintage' | 'openrb338-2.0', s: { sampleRate: number; totalFrames: number; events: Live303Event[] }, module: WebAssembly.Module) {
    const { voice } = await bootProcessor(s.sampleRate);
    await voice.port.deliver({ type: 'init-openrb338', data: { module } });
    await voice.port.deliver({ type: 'set-303-model', data: { model, engine: 'openrb338' } });
    expect(voice.port.posted.find((m) => m.type === 'openrb338-unavailable')).toBeUndefined();
    const paramFunc: Record<number, string> = {
      [PARAM.cutoff]: 'jc303_setCutoff', [PARAM.resonance]: 'jc303_setResonance', [PARAM.envMod]: 'jc303_setEnvMod',
      [PARAM.decay]: 'jc303_setDecay', [PARAM.accent]: 'jc303_setAccent', [PARAM.waveform]: 'jc303_setWaveform',
    };
    const time = (frame: number) => frame / s.sampleRate;
    const out = new Float32Array(s.totalFrames);
    const events = sortEvents(s.events) as Live303Event[];
    let next = 0;
    for (let block = 0; block < s.totalFrames; block += BLOCK) {
      // The scheduler posts ahead: everything due in this block arrives before it renders.
      while (next < events.length && events[next].frame < block + BLOCK) {
        const e = events[next++];
        if (e.kind === 'on') await voice.port.deliver({ type: 'noteOn', data: { note: e.note, velocity: e.velocity, audioTime: time(e.frame), slide: e.slide } });
        else if (e.kind === 'off') await voice.port.deliver({ type: 'noteOff', data: { note: e.note, audioTime: time(e.frame) } });
        else if (e.kind === 'param') await voice.port.deliver({ type: 'param', data: { func: paramFunc[e.id], value: e.value, audioTime: time(e.frame) || undefined } });
        else await voice.port.deliver({ type: 'allNotesOff' });
      }
      const [left, right] = renderBlock(voice, block);
      expect(right).toEqual(left);
      out.set(left, block);
    }
    return out;
  }

  function expectBitExact(live: Float32Array, reference: Float32Array): void {
    expect(live.length).toBe(reference.length);
    let firstDiff = -1;
    for (let i = 0; i < live.length && firstDiff < 0; i++) if (!Object.is(live[i], reference[i])) firstDiff = i;
    expect(firstDiff).toBe(-1);
    expect(Math.max(...live.map(Math.abs))).toBeGreaterThan(0.05);
  }

  const MODES = [['openrb338-vintage', 'vintage'], ['openrb338-2.0', 'v2']] as const;

  it.each(MODES)('%s at 44.1 kHz equals the reference render, bit for bit', async (model, mode) => {
    const bytes = readFileSync(OPENRB_WASM);
    const s = rebirthForm(44100);
    const live = await playLive(model, s, new WebAssembly.Module(bytes));
    expectBitExact(live, renderOpenrb338(await referenceInstance(bytes), mode, s));
  });

  it.each(MODES)('%s: Hyphon\'s slide scheduling plays as ReBirth\'s form (slides glide, the next step retriggers)', async (model, mode) => {
    const bytes = readFileSync(OPENRB_WASM);
    const live = await playLive(model, hyphonForm(44100), new WebAssembly.Module(bytes));
    const reference = renderOpenrb338(await referenceInstance(bytes), mode, hyphonFormReference(44100));
    expectBitExact(live, reference);
    // Without the slide flag the same notes retrigger instead: audibly different.
    const unflagged = hyphonForm(44100);
    unflagged.events.forEach((e) => { e.slide = false; });
    const retriggered = await playLive(model, unflagged, new WebAssembly.Module(bytes));
    expect(retriggered).not.toEqual(live);
  });

  it('at 48 kHz the module resamples: finite and audible', async () => {
    const module = new WebAssembly.Module(readFileSync(OPENRB_WASM));
    const s = rebirthForm(48000);
    s.events = s.events.filter((e) => e.kind !== 'alloff');
    const live = await playLive('openrb338-2.0', s, module);
    expect(live.every(Number.isFinite)).toBe(true);
    expect(Math.max(...live.map(Math.abs))).toBeGreaterThan(0.05);
  });
});

// ── Rest steps (divergence 2): RBS-imported rests through the event route ──

/** The main thread's VoiceEventRoute on batched messages, delivered to `voice` on flush. */
function openRoute(rate: number) {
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

describe('open303-processor openrb-338 rest steps (stub module)', () => {
  const RATE = 48000;
  let x: Record<string, ReturnType<typeof vi.fn>>;
  let stubMemory: WebAssembly.Memory;
  let withRest: boolean;
  const t = (frame: number) => frame / RATE;

  beforeEach(() => {
    stubMemory = new WebAssembly.Memory({ initial: 1 });
    withRest = true;
    x = {
      openrb303_abi_version: vi.fn(() => OPENRB338_ABI_VERSION),
      openrb303_create: vi.fn(() => 1),
      openrb303_destroy: vi.fn(),
      openrb303_set_mode: vi.fn(),
      openrb303_set_param: vi.fn(),
      openrb303_note_on: vi.fn(),
      openrb303_note_off: vi.fn(),
      openrb303_all_notes_off: vi.fn(),
      openrb303_rest: vi.fn(),
      openrb303_buffer: vi.fn(() => 1024),
      openrb303_render: vi.fn(),
    };
    vi.spyOn(WebAssembly, 'Instance').mockImplementation(function () {
      const { openrb303_rest, ...rest } = x;
      return { exports: { memory: stubMemory, ...rest, ...(withRest ? { openrb303_rest } : {}) } };
    } as unknown as typeof WebAssembly.Instance);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetHyphonNativeSessionForTests();
  });

  async function bootOpenrb() {
    const r = openRoute(RATE);
    const { voice, calls } = await bootProcessor(RATE, r.transport);
    await voice.port.deliver({ type: 'init-openrb338', data: { module: emptyModule() } });
    await voice.port.deliver({ type: 'set-303-model', data: { model: 'openrb338-vintage', engine: 'openrb338' } });
    return { ...r, voice, calls };
  }

  /** Module calls in the order they were made. */
  const order = () => (['openrb303_note_on', 'openrb303_note_off', 'openrb303_rest', 'openrb303_all_notes_off'] as const)
    .flatMap((name) => x[name].mock.calls.map((c, i) => ({ c: `${name.slice(10)} ${c.slice(1).join(' ')}`.trim(), o: x[name].mock.invocationCallOrder[i] })))
    .sort((a, b) => a.o - b.o).map((e) => e.c);

  it('a rest is openrb303_rest on its frame, and its note-off reaches the module with nothing held', async () => {
    const { voice, flush, rest, route } = await bootOpenrb();
    route.noteOn(36, NORMAL_VELOCITY, t(0));
    route.noteOff(36, t(40));
    rest(43, ACCENT_VELOCITY, t(40), t(70));
    await flush(voice);
    renderBlock(voice, 0);
    expect(order()).toEqual(['note_on 36 90', 'note_off 36', 'rest 43 127', 'note_off 43']);
    // Cut at each event: the rest and its note-off land on their own frames.
    expect(x.openrb303_render.mock.calls.map(([, n]) => n as number)).toEqual([40, 30, 58]);
  });

  it('with a note held, the rest still plays but its note-off does not close that gate', async () => {
    const { voice, flush, rest, route } = await bootOpenrb();
    route.noteOn(43, NORMAL_VELOCITY, t(0));
    rest(43, NORMAL_VELOCITY, t(20), t(50)); // same pitch as the held note
    route.noteOff(43, t(100));
    await flush(voice);
    renderBlock(voice, 0);
    expect(order()).toEqual(['note_on 43 90', 'rest 43 90', 'note_off 43']);
    expect(x.openrb303_note_off.mock.invocationCallOrder[0]).toBeGreaterThan(x.openrb303_rest.mock.invocationCallOrder[0]);
  });

  it('a slide keeps a rest\'s pending note-off (it is not the gate the slide holds)', async () => {
    const { voice, flush, rest, route } = await bootOpenrb();
    // Nothing held: the slide's note-on drops pending gate closes, but not the rest's.
    rest(40, NORMAL_VELOCITY, t(10), t(40));
    route.noteOn(41, NORMAL_VELOCITY, t(40), OPENRB338_SLIDE_ARG);
    await flush(voice);
    renderBlock(voice, 0);
    expect(order()).toEqual(['rest 40 90', 'note_off 40', 'note_on 41 90']);
  });

  it('a module without openrb303_rest drops the rest and its note-off', async () => {
    withRest = false;
    const { voice, flush, rest } = await bootOpenrb();
    rest(40, NORMAL_VELOCITY, t(10), t(40));
    await flush(voice);
    renderBlock(voice, 0);
    expect(order()).toEqual([]);
  });

  it('a stop drops pending rests; a switch away drops them and native voices never see one', async () => {
    const { voice, flush, rest, route, calls } = await bootOpenrb();
    rest(40, NORMAL_VELOCITY, t(200), t(230));
    route.stop(true);
    await flush(voice);
    renderBlock(voice, 0);
    renderBlock(voice, BLOCK);
    renderBlock(voice, 2 * BLOCK);
    expect(x.openrb303_rest).not.toHaveBeenCalled();

    rest(40, NORMAL_VELOCITY, t(900), t(930));
    await flush(voice);
    renderBlock(voice, 3 * BLOCK); // queued on the openrb voice, due later
    await voice.port.deliver({ type: 'set-303-model', data: { model: 'stock-open303', engine: 'open303' } });
    calls.length = 0;
    rest(41, NORMAL_VELOCITY, t(600), t(630));
    route.noteOn(45, NORMAL_VELOCITY, t(600));
    await flush(voice);
    for (let b = 4; b < 6; b++) renderBlock(voice, b * BLOCK);
    expect(x.openrb303_rest).not.toHaveBeenCalled();
    // Only the plain note reaches the native voice.
    expect(calls.filter((c) => c === 'open303_push_event')).toHaveLength(1);
  });
});

describe.skipIf(!existsSync(OPENRB_WASM))('open303-processor openrb-338 rest steps (real openrb338.wasm)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetHyphonNativeSessionForTests();
  });

  const RATE = 44100;
  const STEP = 0.125;

  /**
   * One DEVL "303 " pattern, 8 steps: notes, plain and accented rests, a
   * transposed rest. Imported through the real parser and converter.
   */
  function importedPart() {
    const payload = new Uint8Array(TB303_CHUNK_PAYLOAD_SIZE);
    const base = TB303_PATTERN_DATA_OFFSET;
    payload[base + 1] = 8;
    const steps: Array<[number, number]> = [
      [0, TB303_FLAG_NOTE], [7, 0], [3, TB303_FLAG_NOTE | TB303_FLAG_ACCENT], [10, TB303_FLAG_ACCENT],
      [5, TB303_FLAG_TRANSPOSE_UP], [0, TB303_FLAG_NOTE], [2, 0], [9, TB303_FLAG_NOTE],
    ];
    steps.forEach(([pitch, flags], s) => {
      payload[base + 2 + s * 2] = pitch;
      payload[base + 3 + s * 2] = flags;
    });
    const pattern = parseTb303DeviceChunk(payload, 0)[0];
    const ctx = { options: {} as RbsImportOptions, stepStats: { slideCount: 0, accentCount: 0, tieCount: 0, totalSteps: 0 } };
    return convertTb303ToPartSequence(ctx, pattern, 8, false);
  }

  type Ev = { frame: number; kind: 'on' | 'off' | 'rest' | 'restOff' | 'param'; note: number; value: number };

  /** What playSynth / playRest303 send for the part, at the 44.1 kHz frames the route stamps. */
  function dispatch(seq: PartSequence, rests: boolean): Ev[] {
    const f = (sec: number) => Math.round(sec * RATE);
    const events: Ev[] = [
      { frame: 0, kind: 'param', note: PARAM.cutoff, value: 0.3 },
      { frame: 0, kind: 'param', note: PARAM.decay, value: 0.7 },
      { frame: 0, kind: 'param', note: PARAM.envMod, value: 0.8 },
    ];
    seq.steps.forEach((step, i) => {
      const time = i * STEP;
      if (step) {
        const note = noteToMidi(step.note)!;
        events.push({ frame: f(time), kind: 'on', note, value: Math.round(step.velocity * 127) });
        events.push({ frame: f(time + (step.length ?? 1) * STEP), kind: 'off', note, value: 0 });
        return;
      }
      const rest = restStepAt(seq, i);
      if (rest && rests) {
        const note = noteToMidi(rest.note)!;
        events.push({ frame: f(time), kind: 'rest', note, value: Math.round(rest.velocity * 127) });
        events.push({ frame: f(time + rest.length * STEP), kind: 'restOff', note, value: 0 });
      }
    });
    return events.map((e, i) => ({ e, i })).sort((a, b) => a.e.frame - b.e.frame || a.i - b.i).map(({ e }) => e);
  }

  const totalFrames = Math.ceil((9 * STEP * RATE) / BLOCK) * BLOCK;

  async function playLive(events: Ev[], module: WebAssembly.Module): Promise<Float32Array> {
    const r = openRoute(RATE);
    const { voice } = await bootProcessor(RATE, r.transport);
    await voice.port.deliver({ type: 'init-openrb338', data: { module } });
    await voice.port.deliver({ type: 'set-303-model', data: { model: 'openrb338-vintage', engine: 'openrb338' } });
    const out = new Float32Array(totalFrames);
    const time = (frame: number) => frame / RATE;
    let next = 0;
    for (let block = 0; block < totalFrames; block += BLOCK) {
      while (next < events.length && events[next].frame < block + BLOCK) {
        const e = events[next++];
        if (e.kind === 'on') r.route.noteOn(e.note, e.value, time(e.frame));
        else if (e.kind === 'off') r.route.noteOff(e.note, time(e.frame));
        else if (e.kind === 'rest') r.route.noteOn(e.note, e.value, time(e.frame), OPENRB338_REST_ARG);
        else if (e.kind === 'restOff') r.route.noteOff(e.note, time(e.frame), OPENRB338_REST_ARG);
        else r.route.param(e.note, e.value, time(e.frame));
      }
      await r.flush(voice);
      out.set(renderBlock(voice, block)[0], block);
    }
    return out;
  }

  /** The module driven directly, ReBirth's calls on their frames: the with-rests reference. */
  function reference(x: Openrb338Exports, events: Ev[]): Float32Array {
    const handle = x.openrb303_create(RATE, OPENRB338_MODE_IDS.vintage);
    const ptr = x.openrb303_buffer(handle, BLOCK) >>> 0;
    const out = new Float32Array(totalFrames);
    let pos = 0;
    const renderTo = (end: number) => {
      while (pos < end) {
        const n = Math.min(BLOCK, end - pos);
        x.openrb303_render(handle, n);
        out.set(new Float32Array(x.memory.buffer, ptr, n), pos);
        pos += n;
      }
    };
    for (const e of events) {
      renderTo(Math.min(e.frame, totalFrames));
      if (e.kind === 'on') x.openrb303_note_on(handle, e.note, e.value);
      else if (e.kind === 'off' || e.kind === 'restOff') x.openrb303_note_off(handle, e.note);
      else if (e.kind === 'rest') x.openrb303_rest!(handle, e.note, e.value);
      else x.openrb303_set_param(handle, e.note, e.value);
    }
    renderTo(totalFrames);
    x.openrb303_destroy(handle);
    return out;
  }

  it('an imported DEVL pattern with rests at 44.1 kHz equals the with-rests reference, bit for bit', async () => {
    const bytes = readFileSync(OPENRB_WASM);
    const seq = importedPart();
    expect(seq.rests?.filter(Boolean)).toHaveLength(4);
    const withRests = dispatch(seq, true);
    const x = await referenceInstance(bytes);
    expect(typeof x.openrb303_rest).toBe('function');
    const live = await playLive(withRests, new WebAssembly.Module(bytes));
    const expected = reference(x, withRests);
    let firstDiff = -1;
    for (let i = 0; i < live.length && firstDiff < 0; i++) if (!Object.is(live[i], expected[i])) firstDiff = i;
    expect(firstDiff).toBe(-1);
    expect(Math.max(...live.map(Math.abs))).toBeGreaterThan(0.05);

    // The rests are heard: without them the same notes render differently.
    const withoutRests = await playLive(dispatch(seq, false), new WebAssembly.Module(bytes));
    expect(withoutRests).not.toEqual(live);
  });
});
