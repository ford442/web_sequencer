import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { acquireHyphonNativeSession, resetHyphonNativeSessionForTests, type HyphonNativeSession } from '../hyphonNativeSession';
import { NATIVE_VOICE_MAX_BLOCK_FRAMES } from '../hyphonNativeImports';
import { frameAtTime } from '../../shared/rt/audioClock';
import { EventRingWriter, isEventRing } from '../../shared/rt/eventRing';
import { MessageEventSink, RingEventSink, type EngineEventSink } from '../../shared/rt/eventTransport';
import { DrumkitEvent, VoiceEvent, type HyphonNativeExports } from '../../shared/rt/hyphonNativeExports';

/**
 * #1344 acceptance, end to end in Node: the real worklet bundles
 * (drumkit-processor, open303-processor, prophecy-processor) on the real
 * hyphon_native.st.wasm, a kick, a 303 note and a Prophecy note posted for the
 * same audioTime — and each starts on the same sample, wherever that time
 * falls in the 128-frame block. Before the voice core, the 303 note played
 * whenever its message landed and drums waited for the next block boundary.
 *
 * Integration tier (vitest.integration.files.ts): CI builds the native module
 * first and sets HYPHON_REQUIRE_NATIVE=1, which turns a missing build into a
 * failure; elsewhere the suite skips without one.
 */

const WASM = resolve(__dirname, '../../../public/hyphon_native.st.wasm');
const MAP = resolve(__dirname, '../../../public/hyphon_wasm_export_map.st.json');
const SAMPLE_RATE = 48000;
const BLOCK = 128;

class FakePort {
  onmessage: ((e: MessageEvent) => unknown) | null = null;
  readonly posted: Array<{ type: string; error?: string }> = [];
  postMessage(msg: { type: string }) {
    // The clock reuses one message object — keep a copy.
    this.posted.push({ ...msg });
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
  currentTime?: number;
  sampleRate?: number;
  AudioWorkletProcessor?: new () => { port: FakePort };
  registerProcessor?: (name: string, ctor: VoiceCtor) => void;
};

const haveWasm = existsSync(WASM) && existsSync(MAP);
const nativeRequired = process.env.HYPHON_REQUIRE_NATIVE === '1';

beforeAll(async () => {
  g.AudioWorkletProcessor = class {
    readonly port = new FakePort();
  };
  g.registerProcessor = (name, ctor) => registered.set(name, ctor);
  g.sampleRate = SAMPLE_RATE;
  await import('../drumkit-processor');
  await import('../open303-processor');
  await import('../prophecy-processor');
  await import('../clock-processor');
});

afterAll(() => {
  delete g.currentFrame;
  delete g.currentTime;
  delete g.sampleRate;
});

afterEach(() => {
  vi.restoreAllMocks();
  resetHyphonNativeSessionForTests();
});

/** `events`: each voice's control-plane transport (EngineEventSink.transport, #1497). */
async function bootVoices(rate = SAMPLE_RATE, events: { drums?: unknown; bass?: unknown; lead?: unknown } = {}) {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const wasm = readFileSync(WASM);
  const init = () => ({
    type: 'init-wasm',
    data: {
      wasmBytes: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength),
      sampleRate: rate,
      isThreaded: false,
      variant: 'st',
      exportMap: JSON.parse(readFileSync(MAP, 'utf8')) as Record<string, string>,
    },
  });
  const make = async (name: string, events?: unknown) => {
    const v = new (registered.get(name)!)();
    const message = init();
    await v.port.deliver(events === undefined ? message : { ...message, data: { ...message.data, events } });
    expect(v.port.posted.map((m) => m.type), `${name}: ${JSON.stringify(v.port.posted)}`).toContain('ready');
    return v;
  };
  return {
    drums: await make('drumkit-processor', events.drums),
    bass: await make('open303-processor', events.bass),
    lead: await make('prophecy-processor', events.lead),
  };
}

/** The audio session's instance, as the worklets join it — for calling a voice's exports directly. */
async function nativeSession(): Promise<HyphonNativeSession> {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const wasm = readFileSync(WASM);
  return acquireHyphonNativeSession({
    wasmBytes: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength),
    isThreaded: false,
    exportMap: JSON.parse(readFileSync(MAP, 'utf8')) as Record<string, string>,
  });
}

/** The session's exports as the build under test provides them (all of the generated API). */
function exportsOf(native: HyphonNativeSession): HyphonNativeExports {
  return native.exports as HyphonNativeExports;
}

/** A drum kit voice on `native`, rendered block by block: its left lane from `start`. */
function drumVoice(native: HyphonNativeSession) {
  const x = exportsOf(native);
  const h = x.drumkit_create();
  expect(h).toBeGreaterThan(0);
  expect(x.drumkit_init(h, SAMPLE_RATE, NATIVE_VOICE_MAX_BLOCK_FRAMES)).toBe(1);
  const render = (start: number, blocks: number) => {
    const out = new Float32Array(blocks * BLOCK);
    for (let b = 0; b < blocks; b++) {
      const ptr = x.drumkit_render(h, start + b * BLOCK, BLOCK);
      expect(ptr).toBeGreaterThan(0);
      out.set(new Float32Array(native.memory!.buffer, ptr, BLOCK), b * BLOCK);
    }
    return out;
  };
  return { h, render };
}

/** Render `blocks` from `startFrame` and return each voice's left channel, concatenated. */
function renderAll(voices: Voice[], startFrame: number, blocks: number): Float32Array[] {
  const out = voices.map(() => new Float32Array(blocks * BLOCK));
  for (let b = 0; b < blocks; b++) {
    g.currentFrame = startFrame + b * BLOCK;
    voices.forEach((v, i) => {
      const left = new Float32Array(BLOCK);
      const right = new Float32Array(BLOCK);
      v.process([], [[left, right], [new Float32Array(BLOCK), new Float32Array(BLOCK)]], {});
      out[i].set(left, b * BLOCK);
    });
  }
  return out;
}

const firstNonZero = (a: Float32Array) => a.findIndex((s) => s !== 0);
const firstDifference = (a: Float32Array, b: Float32Array) => a.findIndex((s, i) => s !== b[i]);

it.skipIf(!nativeRequired)('has the native build when HYPHON_REQUIRE_NATIVE=1', () => {
  expect(haveWasm, `${WASM} missing — build native for the integration tier`).toBe(true);
});

describe.skipIf(!haveWasm)('voice timing on the real hyphon_native.st.wasm (#1344)', () => {
  it('a kick, a 303 note and a Prophecy note on one audioTime start on the same sample', async () => {
    const start = SAMPLE_RATE * 2; // block-aligned: frame 96000
    const lag: Record<string, number[]> = { kick: [], bass: [], lead: [] };
    for (const offset of [0, 1, 37, 127]) {
      // A reference render without the notes: Prophecy is not silent at rest.
      const ref = await bootVoices();
      const [, , leadRef] = renderAll([ref.drums, ref.bass, ref.lead], start, 8);
      resetHyphonNativeSessionForTests();

      const { drums, bass, lead } = await bootVoices();
      // The authentic jc303 voice: silent until its amp envelope opens. (The
      // custom open303 engine drones between notes, and its ladder filter
      // keeps a pitch change below float resolution for a few samples — a
      // first-difference onset would measure the filter, not the event.)
      await bass.port.deliver({ type: 'set-engine', data: { engine: 'jc303' } });
      const at = start + 2 * BLOCK + offset;
      const audioTime = at / SAMPLE_RATE;
      await drums.port.deliver({ type: 'trigger', data: { voice: 0, velocity: 1, a: 50, b: 0.6, c: 0.6, d: 1, audioTime } });
      await bass.port.deliver({ type: 'noteOn', data: { note: 36, velocity: 100, audioTime } });
      await lead.port.deliver({ type: 'noteOn', data: { note: 57, velocity: 100, audioTime } });
      const [kick, bassOut, leadOut] = renderAll([drums, bass, lead], start, 8);

      const frame = at - start;
      lag.kick.push(firstNonZero(kick) - frame);
      lag.bass.push(firstNonZero(bassOut) - frame);
      lag.lead.push(firstDifference(leadOut, leadRef) - frame);
      resetHyphonNativeSessionForTests();
    }
    // Every voice sounds on the event's own sample, at every in-block offset.
    expect(lag).toEqual({ kick: [0, 0, 0, 0], bass: [0, 0, 0, 0], lead: [0, 0, 0, 0] });
  });

  it.each(['message', 'ring'] as const)(
    'a kick sent as control-plane records (%s transport) is sample-identical to the trigger message (#1497)',
    async (kind) => {
      const start = SAMPLE_RATE * 2;
      const at = start + 2 * BLOCK + 37; // mid-block
      const audioTime = at / SAMPLE_RATE;

      const legacy = await bootVoices();
      await legacy.drums.port.deliver({ type: 'trigger', data: { voice: 0, velocity: 1, a: 50, b: 0.6, c: 0.6, d: 1, pan: 0, audioTime } });
      const [viaMessage] = renderAll([legacy.drums], start, 8);
      resetHyphonNativeSessionForTests();

      // What DrumKitEngine.play sends: a pan, then the trigger, on the hit's frame.
      const posted: unknown[] = [];
      const sink: EngineEventSink =
        kind === 'ring' ? new RingEventSink() : new MessageEventSink({ postMessage: (m) => posted.push(m) });
      const { drums } = await bootVoices(SAMPLE_RATE, { drums: sink.transport });
      const frame = frameAtTime(audioTime, SAMPLE_RATE);
      sink.push(frame, DrumkitEvent.SetPan, 0, 0);
      sink.push(frame, VoiceEvent.Trigger, 0, 1, 50, 0.6, 0.6, 1);
      sink.flush();
      for (const m of posted) await drums.port.deliver(m);
      const [viaBus] = renderAll([drums], start, 8);

      expect(firstNonZero(viaBus)).toBe(at - start);
      expect(firstDifference(viaBus, viaMessage)).toBe(-1);
    },
  );

  it('a voice\'s own ring in wasm memory: records written there in place play sample-identical to push_event (#1497 P2)', async () => {
    const start = SAMPLE_RATE * 2;
    const frame = start + 2 * BLOCK + 37; // mid-block

    const viaPush = await nativeSession();
    const pushed = drumVoice(viaPush);
    exportsOf(viaPush).drumkit_push_event(pushed.h, frame, DrumkitEvent.SetPan, 0, 0, 0, 0, 0, 0);
    exportsOf(viaPush).drumkit_push_event(pushed.h, frame, VoiceEvent.Trigger, 0, 1, 50, 0.6, 0.6, 1);
    const reference = pushed.render(start, 8);
    resetHyphonNativeSessionForTests();

    // What the main thread does on the pthread build, through the address
    // the worklet offers: write the voice's ring itself.
    const native = await nativeSession();
    const voice = drumVoice(native);
    const at = exportsOf(native).drumkit_event_inbox(voice.h);
    expect(isEventRing(native.memory!.buffer, at), 'the C++ ring header is the one eventRing.ts reads').toBe(true);
    const ring = new EventRingWriter(native.memory!.buffer, at);
    ring.push(frame, DrumkitEvent.SetPan, 0, 0);
    ring.push(frame, VoiceEvent.Trigger, 0, 1, 50, 0.6, 0.6, 1);
    expect(ring.size).toBe(2);
    const inPlace = voice.render(start, 8);

    expect(ring.size, 'the voice took both records from its ring').toBe(0);
    expect(firstNonZero(inPlace)).toBe(frame - start);
    expect(firstDifference(inPlace, reference)).toBe(-1);
  });

  it('a CANCEL_NOTES record drops the hits queued before it, not the one after (#1497 P2)', async () => {
    const start = SAMPLE_RATE * 2;
    const restart = start + 4 * BLOCK + 5;

    const only = await nativeSession();
    const ref = drumVoice(only);
    exportsOf(only).drumkit_push_event(ref.h, restart, VoiceEvent.Trigger, 0, 1, 50, 0.6, 0.6, 1);
    const reference = ref.render(start, 8);
    resetHyphonNativeSessionForTests();

    const native = await nativeSession();
    const voice = drumVoice(native);
    const ring = new EventRingWriter(native.memory!.buffer, exportsOf(native).drumkit_event_inbox(voice.h));
    ring.push(start + 2 * BLOCK + 37, VoiceEvent.Trigger, 0, 1, 50, 0.6, 0.6, 1); // queued ahead
    ring.push(0, VoiceEvent.CancelNotes, 0, 0); // transport stop
    ring.push(restart, VoiceEvent.Trigger, 0, 1, 50, 0.6, 0.6, 1); // play again, same task
    const out = voice.render(start, 8);

    expect(firstNonZero(out)).toBe(restart - start);
    expect(firstDifference(out, reference)).toBe(-1);
  });

  it('a jc303 note and a Prophecy note sent as records play sample-identical to their noteOn messages (#1497 P2)', async () => {
    const start = SAMPLE_RATE * 2;
    const at = start + 2 * BLOCK + 37;
    const audioTime = at / SAMPLE_RATE;

    const legacy = await bootVoices();
    await legacy.bass.port.deliver({ type: 'set-engine', data: { engine: 'jc303' } });
    await legacy.bass.port.deliver({ type: 'noteOn', data: { note: 36, velocity: 100, audioTime } });
    await legacy.lead.port.deliver({ type: 'noteOn', data: { note: 57, velocity: 100, audioTime } });
    const [bassMessage, leadMessage] = renderAll([legacy.bass, legacy.lead], start, 8);
    resetHyphonNativeSessionForTests();

    // What Open303Oscillator / ProphecyOscillator send on the single-threaded
    // build: one batch per tick on each part's route.
    const posted = { bass: [] as unknown[], lead: [] as unknown[] };
    const bassSink = new MessageEventSink({ postMessage: (m) => posted.bass.push(m) });
    const leadSink = new MessageEventSink({ postMessage: (m) => posted.lead.push(m) });
    const { bass, lead } = await bootVoices(SAMPLE_RATE, { bass: bassSink.transport, lead: leadSink.transport });
    await bass.port.deliver({ type: 'set-engine', data: { engine: 'jc303' } });
    const frame = frameAtTime(audioTime, SAMPLE_RATE);
    bassSink.push(frame, VoiceEvent.NoteOn, 36, 100);
    leadSink.push(frame, VoiceEvent.NoteOn, 57, 100);
    bassSink.flush();
    leadSink.flush();
    for (const m of posted.bass) await bass.port.deliver(m);
    for (const m of posted.lead) await lead.port.deliver(m);
    const [bassBus, leadBus] = renderAll([bass, lead], start, 8);

    expect(firstNonZero(bassBus)).toBe(at - start);
    expect(firstDifference(bassBus, bassMessage)).toBe(-1);
    expect(firstDifference(leadBus, leadMessage)).toBe(-1);
  });

  it('a 303 noteOff waits for its frame: the gate closes on the step boundary, not on arrival', async () => {
    // jc303 (rosic) has an amp envelope that releases on noteOff: a gate that
    // closed on arrival — the pre-#1344 behaviour — would cut the note short.
    const run = async (gateFrames: number) => {
      const { bass } = await bootVoices();
      await bass.port.deliver({ type: 'set-engine', data: { engine: 'jc303' } });
      const start = SAMPLE_RATE;
      const on = start + 64;
      await bass.port.deliver({ type: 'noteOn', data: { note: 36, velocity: 100, audioTime: on / SAMPLE_RATE } });
      await bass.port.deliver({ type: 'noteOff', data: { note: 36, audioTime: (on + gateFrames) / SAMPLE_RATE } });
      const [out] = renderAll([bass], start, 64);
      resetHyphonNativeSessionForTests();
      return out;
    };
    const long = await run(6000);
    const short = await run(600);
    // Identical until the shorter gate closes, then they part.
    expect(firstDifference(long, short)).toBe(64 + 600);
  });

  it('a flam inside one block: each drum hit starts on its own frame, at 44.1, 48 and 96 kHz', async () => {
    // A flam: a kick, then a closed hat 1.5 ms later (1 ms at 96 kHz, where
    // 1.5 ms is more than a block), both inside one 128-frame block. Before
    // #1344 P4 both would have started on the block's first frame.
    const flam = async (rate: number, kickOffset: number, gapSec: number, withHat: boolean) => {
      g.sampleRate = rate;
      try {
        const { drums } = await bootVoices(rate);
        const start = rate * 2;
        const blockStart = start + 2 * BLOCK;
        const hatAt = blockStart + kickOffset + Math.round(gapSec * rate);
        // Posted latest first: the voice's event ring orders them by frame.
        if (withHat) {
          await drums.port.deliver({ type: 'trigger', data: { voice: 2, velocity: 1, a: 400, b: 0.1, c: 0.7, d: 0, audioTime: hatAt / rate } });
        }
        await drums.port.deliver({ type: 'trigger', data: { voice: 0, velocity: 1, a: 50, b: 0.6, c: 0.6, d: 1, audioTime: (blockStart + kickOffset) / rate } });
        const [out] = renderAll([drums], start, 6);
        resetHyphonNativeSessionForTests();
        return { out, hatFrame: hatAt - start };
      } finally {
        g.sampleRate = SAMPLE_RATE;
      }
    };
    for (const [rate, gapSec] of [[44100, 0.0015], [48000, 0.0015], [96000, 0.001]] as const) {
      const kickOffset = 20;
      const kickOnly = await flam(rate, kickOffset, gapSec, false);
      const both = await flam(rate, kickOffset, gapSec, true);
      const gap = Math.round(gapSec * rate);
      expect(kickOffset + gap, `${rate} Hz: the flam fits one block`).toBeLessThan(BLOCK);
      // The kick on its own frame; the hat parts from the kick-only render on its own.
      expect(firstNonZero(both.out), `${rate} Hz kick`).toBe(2 * BLOCK + kickOffset);
      expect(firstDifference(both.out, kickOnly.out), `${rate} Hz hat`).toBe(both.hatFrame);
      expect(both.hatFrame - (2 * BLOCK + kickOffset)).toBe(gap);
    }
  });

  it('a drum hit plays at its own pan: centre is the mono kit on both sides, constant power off-centre', async () => {
    const hit = async (pan: number | undefined) => {
      const { drums } = await bootVoices();
      const start = SAMPLE_RATE;
      const audioTime = (start + BLOCK + 37) / SAMPLE_RATE;
      // A snare: noise and tone, so both channels carry a real signal.
      await drums.port.deliver({ type: 'trigger', data: { voice: 1, velocity: 1, a: 200, b: 0.3, c: 3000, d: 0.8, pan, audioTime } });
      const blocks = 40;
      const L = new Float32Array(blocks * BLOCK);
      const R = new Float32Array(blocks * BLOCK);
      for (let b = 0; b < blocks; b++) {
        g.currentFrame = start + b * BLOCK;
        const left = new Float32Array(BLOCK);
        const right = new Float32Array(BLOCK);
        drums.process([], [[left, right]], {});
        L.set(left, b * BLOCK);
        R.set(right, b * BLOCK);
      }
      resetHyphonNativeSessionForTests();
      return { L, R };
    };
    const energy = (a: Float32Array) => a.reduce((s, x) => s + x * x, 0);

    const centre = await hit(undefined);
    expect(energy(centre.L)).toBeGreaterThan(0);
    expect(Array.from(centre.R)).toEqual(Array.from(centre.L));

    const left = await hit(-1);
    expect(energy(left.R)).toBeLessThan(1e-9 * energy(left.L));
    // Constant power: L² + R² matches the centred hit (2 · mono²).
    const quarter = await hit(0.5);
    const total = (h: { L: Float32Array; R: Float32Array }) => energy(h.L) + energy(h.R);
    expect(total(left) / total(centre)).toBeCloseTo(1, 4);
    expect(total(quarter) / total(centre)).toBeCloseTo(1, 4);
    expect(energy(quarter.R)).toBeGreaterThan(energy(quarter.L));
  });

  it('set-split takes a drum out of the kit onto its own output, sample for sample', async () => {
    const start = SAMPLE_RATE;
    const blocks = 24;
    /** The kit and its four split outputs (left lanes) for a kick + hat bar. */
    const bar = async (mask: number, voices = [0, 2]) => {
      const { drums } = await bootVoices();
      if (mask) await drums.port.deliver({ type: 'set-split', data: { mask } });
      const audioTime = (start + BLOCK + 37) / SAMPLE_RATE;
      if (voices.includes(0)) await drums.port.deliver({ type: 'trigger', data: { voice: 0, velocity: 1, a: 50, b: 0.6, c: 0.6, d: 1, audioTime } });
      if (voices.includes(2)) await drums.port.deliver({ type: 'trigger', data: { voice: 2, velocity: 1, a: 400, b: 0.1, c: 0.7, d: 0, audioTime } });
      const out = Array.from({ length: 5 }, () => new Float32Array(blocks * BLOCK));
      for (let b = 0; b < blocks; b++) {
        g.currentFrame = start + b * BLOCK;
        const outputs = out.map(() => [new Float32Array(BLOCK), new Float32Array(BLOCK)]);
        drums.process([], outputs, {});
        outputs.forEach(([left], n) => out[n].set(left, b * BLOCK));
      }
      resetHyphonNativeSessionForTests();
      return out;
    };
    const silent = (a: Float32Array) => a.every((v) => v === 0);

    const kick = (await bar(0, [0]))[0];
    const hat = (await bar(0, [2]))[0];
    expect(silent(kick)).toBe(false);
    expect(silent(hat)).toBe(false);

    const joined = await bar(0);
    expect(joined.slice(1).every(silent)).toBe(true);

    const split = await bar(1 << 0);
    expect(Array.from(split[0])).toEqual(Array.from(hat));
    expect(Array.from(split[1])).toEqual(Array.from(kick));
    expect(split.slice(2).every(silent)).toBe(true);
  });

  it('a timed Prophecy note sounds, then releases to silence; untimed, its noteOff lands first', async () => {
    const run = async (timed: boolean) => {
      const { lead } = await bootVoices();
      const start = SAMPLE_RATE;
      const on = timed ? (start + 2 * BLOCK) / SAMPLE_RATE : undefined;
      const off = timed ? (start + 2 * BLOCK + 4800) / SAMPLE_RATE : undefined;
      // What ProphecyManager posts for one sequenced step: both up front.
      await lead.port.deliver({ type: 'noteOn', data: { note: 57, velocity: 100, audioTime: on } });
      await lead.port.deliver({ type: 'noteOff', data: { note: 57, audioTime: off } });
      const [out] = renderAll([lead], start, 1200); // 3.2 s: past the 0.5 s release
      resetHyphonNativeSessionForTests();
      const peak = (a: Float32Array) => a.reduce((m, s) => Math.max(m, Math.abs(s)), 0);
      return { note: peak(out.subarray(0, SAMPLE_RATE / 2)), tail: peak(out.subarray(out.length - SAMPLE_RATE)) };
    };
    const timed = await run(true);
    expect(timed.note).toBeGreaterThan(0.05);
    expect(timed.tail).toBe(0);
    // Both on the next block's first frame: released before it sounded.
    expect((await run(false)).note).toBe(0);
  });

  /**
   * The whole chain (#1344 P5): the real clock worklet posts the steps, a
   * stand-in for the step handler schedules a kick, a jc303 note and a
   * Prophecy note on step 4 at the step's audioTime — exactly what playDrum /
   * playSynth post — and the voices render. Main-thread latency is modelled
   * as a ~2.7 ms round trip: what the clock posts while rendering block N is
   * handled after block N+1 has rendered. (Measured: with the 40 ms lookahead
   * all three start on frame 24616, the step; without, all on 24832.)
   */
  async function playStep4(lookaheadSec: number) {
    const ref = await bootVoices();
    const refRender = { lead: new Float32Array(0) };
    const { drums, bass, lead } = await bootVoices();
    await bass.port.deliver({ type: 'set-engine', data: { engine: 'jc303' } });

    const clock = new (registered.get('clock-processor')!)();
    // 117 BPM: a sixteenth is 6153.8 frames, so steps fall mid-block.
    await clock.port.deliver({ type: 'setTempo', tempo: 117 });
    await clock.port.deliver({ type: 'setSteps', steps: 16 });
    await clock.port.deliver({ type: 'setLookahead', lookahead: lookaheadSec });
    await clock.port.deliver({ type: 'start' });

    const start = SAMPLE_RATE * 2;
    const blocks = 220;
    const kick = new Float32Array(blocks * BLOCK);
    const bassOut = new Float32Array(blocks * BLOCK);
    const leadOut = new Float32Array(blocks * BLOCK);
    refRender.lead = new Float32Array(blocks * BLOCK);
    let stepFrame = -1;
    let inFlight: Array<{ step: number; audioTime: number }> = [];

    for (let b = 0; b < blocks; b++) {
      const frame = start + b * BLOCK;
      g.currentFrame = frame;
      g.currentTime = frame / SAMPLE_RATE;
      clock.port.posted.length = 0;
      clock.process([], [[new Float32Array(BLOCK)]], {});
      const posted = clock.port.posted as unknown as Array<{ type: string; step: number; audioTime: number }>;

      const out = (v: Voice, into: Float32Array) => {
        const left = new Float32Array(BLOCK);
        v.process([], [[left, new Float32Array(BLOCK)], [new Float32Array(BLOCK), new Float32Array(BLOCK)]], {});
        into.set(left, b * BLOCK);
      };
      out(drums, kick);
      out(bass, bassOut);
      out(lead, leadOut);
      out(ref.lead, refRender.lead);

      // The step handler runs now, on what the clock posted one block ago.
      for (const { step, audioTime } of inFlight) {
        if (step !== 4) continue;
        stepFrame = Math.round(audioTime * SAMPLE_RATE) - start;
        await drums.port.deliver({ type: 'trigger', data: { voice: 0, velocity: 1, a: 50, b: 0.6, c: 0.6, d: 1, audioTime } });
        await bass.port.deliver({ type: 'noteOn', data: { note: 36, velocity: 100, audioTime } });
        await lead.port.deliver({ type: 'noteOn', data: { note: 57, velocity: 100, audioTime } });
      }
      inFlight = posted.filter((m) => m.type === 'step').map((m) => ({ step: m.step, audioTime: m.audioTime }));
    }
    resetHyphonNativeSessionForTests();
    return {
      stepFrame,
      kick: firstNonZero(kick),
      bass: firstNonZero(bassOut),
      lead: firstDifference(leadOut, refRender.lead),
    };
  }

  it('with the clock lookahead, drums, 303 and Prophecy start on the step\'s own sample', async () => {
    const r = await playStep4(0.04);
    expect(r.stepFrame).toBeGreaterThan(0);
    expect(r.stepFrame % BLOCK).not.toBe(0); // a mid-block step
    expect({ kick: r.kick, bass: r.bass, lead: r.lead }).toEqual({ kick: r.stepFrame, bass: r.stepFrame, lead: r.stepFrame });
  });

  it('(control) without it, the same step lands late: the clock posts it as it falls', async () => {
    const r = await playStep4(0);
    expect(r.kick).toBeGreaterThan(r.stepFrame);
    expect(r.kick).toBe(r.bass);
    expect(r.kick).toBe(r.lead);
  });
});
