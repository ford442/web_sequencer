/**
 * Divergences 2 and 3 (docs/audio-engine/openrb338-voice.md): RBS-imported rest
 * steps, sliding ones included, reach the openrb-338 voice through the main
 * thread's event route, and only that voice. A stub module pins down the routing; the real openrb338.wasm
 * (when built) checks an imported DEVL pattern with rests bit for bit.
 */
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetHyphonNativeSessionForTests } from '../hyphonNativeSession';
import {
  OPENRB338_ABI_VERSION,
  OPENRB338_MODE_IDS,
  OPENRB338_REST_ARG,
  OPENRB338_SLIDE_ARG,
  OPENRB338_SLIDING_REST_ARG,
  type Openrb338Exports,
} from '../openrb338';
import type { PartSequence } from '../../types';
import { noteToMidi } from '../../utils/musicTheory';
import { restStepAt } from '../../utils/restSteps';
import { instantiateOpenrb338 as referenceInstance } from '../../audio/offline/compare303/openrb338Voice';
import { ACCENT_VELOCITY, NORMAL_VELOCITY, PARAM } from '../../audio/offline/compare303/script';
import {
  BLOCK,
  OPENRB_WASM,
  REST_FIXTURE_STEPS,
  bootProcessor,
  emptyModule,
  importDevlTb303Part,
  installOpen303Processor,
  openRoute,
  renderBlock,
} from './open303ProcessorHarness';

installOpen303Processor();

describe('open303-processor openrb-338 rest steps (stub module)', () => {
  const RATE = 48000;
  let x: Record<string, ReturnType<typeof vi.fn>>;
  let stubMemory: WebAssembly.Memory;
  let withRest: boolean;
  let withRestSlide: boolean;
  const t = (frame: number) => frame / RATE;

  beforeEach(() => {
    stubMemory = new WebAssembly.Memory({ initial: 1 });
    withRest = true;
    withRestSlide = true;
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
      openrb303_rest_slide: vi.fn(),
      openrb303_buffer: vi.fn(() => 1024),
      openrb303_render: vi.fn(),
    };
    vi.spyOn(WebAssembly, 'Instance').mockImplementation(function () {
      const { openrb303_rest, openrb303_rest_slide, ...rest } = x;
      return {
        exports: {
          memory: stubMemory,
          ...rest,
          ...(withRest ? { openrb303_rest } : {}),
          ...(withRestSlide ? { openrb303_rest_slide } : {}),
        },
      };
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
  const order = () => (['openrb303_note_on', 'openrb303_note_off', 'openrb303_rest', 'openrb303_rest_slide', 'openrb303_all_notes_off'] as const)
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

  /** What Open303Oscillator.rest sends for a sliding rest. */
  const slidingRest = (route: { noteOn: (...a: number[]) => unknown; noteOff: (...a: number[]) => unknown }, note: number, on: number, off: number) => {
    route.noteOn(note, NORMAL_VELOCITY, on, OPENRB338_SLIDING_REST_ARG);
    route.noteOff(note, off, OPENRB338_SLIDING_REST_ARG);
  };

  it('a sliding rest is openrb303_rest_slide on its frame; its note-off goes as a rest\'s', async () => {
    const { voice, flush, route } = await bootOpenrb();
    route.noteOn(36, NORMAL_VELOCITY, t(0));
    route.noteOff(36, t(40));
    slidingRest(route, 43, t(40), t(70));
    route.noteOn(45, NORMAL_VELOCITY, t(100));
    await flush(voice);
    renderBlock(voice, 0);
    // The module skips the note-off itself (its slide flag is on) and plays 45 legato.
    expect(order()).toEqual(['note_on 36 90', 'note_off 36', 'rest_slide 43 90', 'note_off 43', 'note_on 45 90']);
    expect(x.openrb303_rest).not.toHaveBeenCalled();
  });

  it('a module with openrb303_rest but not openrb303_rest_slide plays a sliding rest as a plain one', async () => {
    withRestSlide = false;
    const { voice, flush, route } = await bootOpenrb();
    slidingRest(route, 40, t(10), t(40));
    await flush(voice);
    renderBlock(voice, 0);
    expect(order()).toEqual(['rest 40 90', 'note_off 40']);
  });

  it('a slide keeps a sliding rest\'s pending note-off too', async () => {
    const { voice, flush, route } = await bootOpenrb();
    slidingRest(route, 40, t(10), t(40));
    route.noteOn(41, NORMAL_VELOCITY, t(40), OPENRB338_SLIDE_ARG);
    await flush(voice);
    renderBlock(voice, 0);
    expect(order()).toEqual(['rest_slide 40 90', 'note_off 40', 'note_on 41 90']);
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
    slidingRest(route, 42, t(610), t(640));
    route.noteOn(45, NORMAL_VELOCITY, t(600));
    await flush(voice);
    for (let b = 4; b < 6; b++) renderBlock(voice, b * BLOCK);
    expect(x.openrb303_rest).not.toHaveBeenCalled();
    expect(x.openrb303_rest_slide).not.toHaveBeenCalled();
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

  /** One DEVL "303 " pattern, 8 steps: notes, plain and accented rests, a transposed rest. */
  const importedPart = () => importDevlTb303Part(REST_FIXTURE_STEPS);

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
