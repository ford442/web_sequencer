/**
 * Offline rests (divergences 2 and 3, docs/audio-engine/openrb338-voice.md): a
 * stem export of an openrb-338 part with RBS rest steps, sliding ones
 * included, renders what the live voice plays for the same part, bit for bit
 * at 44.1 kHz.
 *
 * The offline side is the real export path (`createStem303Renderer` →
 * `render303FreezeOffline` → the event script → openrb338.wasm). The live side
 * is the real 303 worklet (open303-processor, `Openrb338LiveVoice`) fed the
 * records `playSynth` / `playRest303` send for each step, in the order the
 * step scheduler queues them, through the main thread's event route.
 */
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const loadVoiceModule = vi.hoisted(() => vi.fn());
vi.mock('../../engines/Openrb338ModuleLink', () => ({ loadOpenrb338VoiceModule: loadVoiceModule }));

import type { Note, PartSequence, RestStep, SynthParams } from '../../types';
import { resetHyphonNativeSessionForTests } from '../../audio-worklets/hyphonNativeSession';
import { OPENRB338_REST_ARG, OPENRB338_SLIDING_REST_ARG } from '../../audio-worklets/openrb338';
import { OPEN303_PARAM_IDS } from '../../audio-worklets/open303/shared';
import { DEFAULT_303_PARAMS } from '../../engines/Open303Params';
import { resetOfflineOpenrb338 } from '../../audio/offline/OfflineOpenrb338Engine';
import type { LaneTimeline } from '../../audio/automation/laneResolver';
import { noteToMidi } from '../musicTheory';
import { restStepAt } from '../restSteps';
import { createStem303Renderer } from '../stemExport303';
import {
  BLOCK,
  OPENRB_WASM,
  REST_FIXTURE_STEPS,
  bootProcessor,
  importDevlTb303Part,
  installOpen303Processor,
  openRoute,
  renderBlock,
} from '../../audio-worklets/__tests__/open303ProcessorHarness';

installOpen303Processor();

const RATE = 44100;
const TEMPO = 120;
const STEP = 60 / TEMPO / 4;

const PARAMS = {
  waveform: '303-saw', pitch: 0, filterCutoff: 2400, filterResonance: 14, attack: 0.01, decay: 0.55, sustain: 0,
  release: 0.1, length: STEP, volume: 0.9, delayTime: 0, delayFeedback: 0, delayMix: 0,
  model303: 'openrb338-vintage',
} as SynthParams;

/** The knobs the stem renderer sends at frame 0 (`offlineParams`), in its order. */
const START_PARAMS: Array<[number, number]> = [
  [OPEN303_PARAM_IDS.setWaveform, 0],
  [OPEN303_PARAM_IDS.setCutoff, 2400 / 8000],
  [OPEN303_PARAM_IDS.setResonance, 14 / 20],
  [OPEN303_PARAM_IDS.setEnvMod, DEFAULT_303_PARAMS.envMod],
  [OPEN303_PARAM_IDS.setDecay, 0.55],
  [OPEN303_PARAM_IDS.setAccent, DEFAULT_303_PARAMS.accent],
  [OPEN303_PARAM_IDS.setVolume, 0.9],
];

type Ev = { frame: number; kind: 'on' | 'off' | 'rest' | 'restOff' | 'param'; note: number; value: number; slide?: boolean };

/**
 * What the step handler sends SYNTH B for `seq`, in queue order: a note's
 * note-on and its note-off `length` steps later (playSynth), a rest on an empty
 * step and its note-off `length` steps later (playRest303), each queued when
 * its step is scheduled. No slides here: their parity is covered elsewhere.
 */
function liveEvents(seq: PartSequence): Ev[] {
  const f = (sec: number) => Math.round(sec * RATE);
  const events: Ev[] = START_PARAMS.map(([id, value]) => ({ frame: 0, kind: 'param', note: id, value }));
  seq.steps.forEach((step, i) => {
    const time = i * STEP;
    if (step) {
      const note = noteToMidi(step.note)!;
      events.push({ frame: f(time), kind: 'on', note, value: Math.round((step.velocity ?? 0.8) * 127) });
      events.push({ frame: f(time + (step.length ?? 1) * STEP), kind: 'off', note, value: 0 });
      return;
    }
    const rest = restStepAt(seq, i);
    if (!rest) return;
    const note = noteToMidi(rest.note)!;
    const slide = rest.slide === true;
    events.push({ frame: f(time), kind: 'rest', note, value: Math.round(rest.velocity * 127), slide });
    events.push({ frame: f(time + rest.length * STEP), kind: 'restOff', note, value: 0, slide });
  });
  return events.map((e, i) => ({ e, i })).sort((a, b) => a.e.frame - b.e.frame || a.i - b.i).map(({ e }) => e);
}

/** The `a0` `Open303Oscillator.rest` sends a rest's pair with. */
const restArg = (slide: boolean | undefined) => (slide ? OPENRB338_SLIDING_REST_ARG : OPENRB338_REST_ARG);

async function playLive(events: Ev[], module: WebAssembly.Module, totalFrames: number): Promise<Float32Array> {
  const r = openRoute(RATE);
  const { voice } = await bootProcessor(RATE, r.transport);
  await voice.port.deliver({ type: 'init-openrb338', data: { module } });
  await voice.port.deliver({ type: 'set-303-model', data: { model: 'openrb338-vintage', engine: 'openrb338' } });
  const frames = Math.ceil(totalFrames / BLOCK) * BLOCK;
  const out = new Float32Array(frames);
  const time = (frame: number) => frame / RATE;
  let next = 0;
  for (let block = 0; block < frames; block += BLOCK) {
    while (next < events.length && events[next].frame < block + BLOCK) {
      const e = events[next++];
      if (e.kind === 'on') r.route.noteOn(e.note, e.value, time(e.frame));
      else if (e.kind === 'off') r.route.noteOff(e.note, time(e.frame));
      else if (e.kind === 'rest') r.route.noteOn(e.note, e.value, time(e.frame), restArg(e.slide));
      else if (e.kind === 'restOff') r.route.noteOff(e.note, time(e.frame), restArg(e.slide));
      else r.route.param(e.note, e.value, time(e.frame));
    }
    await r.flush(voice);
    out.set(renderBlock(voice, block)[0], block);
  }
  return out.subarray(0, totalFrames);
}

async function renderStem(sequence: PartSequence) {
  const renderer = createStem303Renderer({
    tempo: TEMPO,
    sampleRate: RATE,
    lanes: [],
    laneTimeline: { totalSteps: sequence.steps.length, stepCount: sequence.steps.length, songMode: false } as LaneTimeline,
  });
  const buffer = await renderer.render({
    track: 'partB',
    params: PARAMS,
    sequence,
    noteFxActive: false,
    generic: () => Promise.reject(new Error('the generic synth was used')),
  });
  return { stem: buffer.getChannelData(0), report: renderer.reports[0] };
}

const n = (note: string, over: Partial<Note> = {}): Note => ({ note, velocity: 0.8, length: 1, ...over });
const r = (note: string, velocity = 0.8, length = 0.5): RestStep => ({ note, velocity, length });

/**
 * Hand-placed rests where the order matters: a rest under a held note (the
 * module slides its pitch, its note-off is not passed on), a rest on the frame
 * a note's gate closes (the gate closes first), a rest whose note-off lands on
 * the next note-on (the note-off first), an accented rest.
 */
function handPart(): PartSequence {
  const steps: (Note | null)[] = [
    n('C2'), null, n('D#2', { velocity: 1 }), n('G2', { length: 2 }), null, null, n('C3'), null,
    null, n('A#1', { velocity: 1, length: 3 }), null, null, null, n('F2'), null, n('C2'),
  ];
  const rests: (RestStep | null)[] = steps.map(() => null);
  rests[1] = r('F2');
  rests[4] = r('A#2', 1); // under G2 (held two steps)
  rests[5] = r('C2', 0.8, 1); // starts where G2's gate closes; its note-off lands on C3's note-on
  rests[7] = r('D2', 1);
  rests[8] = r('G#1');
  rests[10] = r('C3'); // under A#1
  rests[11] = r('F#2', 0.8, 1);
  rests[12] = r('D#2', 1); // where A#1 closes
  rests[14] = r('A#1', 0.8, 1); // note-off on C2's note-on
  return { steps, rests };
}

/**
 * The same part with some rests sliding (divergence 3): one before a note, one
 * under a held note, one whose note-off would land on the next note-on, and
 * one before an accented note.
 */
function slidingPart(): PartSequence {
  const part = handPart();
  for (const i of [1, 4, 5, 8]) part.rests![i] = { ...part.rests![i]!, slide: true };
  return part;
}

/** Node has no OfflineAudioContext: the stem buffer only needs channels to hold samples. */
function stubOfflineAudioContext(): void {
  vi.stubGlobal('OfflineAudioContext', function (channels: number, length: number, sampleRate: number) {
    return {
      length,
      sampleRate,
      numberOfChannels: channels,
      createBuffer: (ch: number, len: number, rate: number) => {
        const data = Array.from({ length: ch }, () => new Float32Array(len));
        return { length: len, sampleRate: rate, numberOfChannels: ch, getChannelData: (c: number) => data[c] } as unknown as AudioBuffer;
      },
    };
  });
}

describe.skipIf(!existsSync(OPENRB_WASM))('stem export: openrb-338 rests offline == live (real openrb338.wasm)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetHyphonNativeSessionForTests();
    resetOfflineOpenrb338();
  });

  const cases: Array<[string, () => PartSequence]> = [
    ['an imported DEVL pattern', () => importDevlTb303Part(REST_FIXTURE_STEPS)],
    ['rests under held notes and on gate closes', handPart],
    ['sliding rests', slidingPart],
  ];

  it.each(cases)('%s renders bit for bit what the live voice plays', async (_name, part) => {
    const bytes = readFileSync(OPENRB_WASM);
    loadVoiceModule.mockResolvedValue({ module: new WebAssembly.Module(bytes) });
    stubOfflineAudioContext();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sequence = part();
    expect(sequence.rests?.some(Boolean)).toBe(true);

    const { stem, report } = await renderStem(sequence).catch((e: unknown) => {
      throw new Error(`${String(e)}: ${warn.mock.calls.map((c) => c.join(' ')).join('; ')}`);
    });
    expect(report).toMatchObject({ route: '303-offline', renderedBy: 'openrb338-vintage', degraded: false });

    const live = await playLive(liveEvents(sequence), new WebAssembly.Module(bytes), stem.length);
    let firstDiff = -1;
    for (let i = 0; i < stem.length && firstDiff < 0; i++) if (!Object.is(stem[i], live[i])) firstDiff = i;
    expect(firstDiff).toBe(-1);
    expect(Math.max(...stem.map(Math.abs))).toBeGreaterThan(0.05);

    // The rests are rendered: the same notes without them sound different.
    resetOfflineOpenrb338();
    const withoutRests = { ...sequence };
    delete withoutRests.rests;
    const { stem: dry } = await renderStem(withoutRests);
    expect(Array.from(dry)).not.toEqual(Array.from(stem));

    // A sliding rest is rendered as one: the same rests without their slide flag sound different.
    if (sequence.rests?.some((rest) => rest?.slide)) {
      resetOfflineOpenrb338();
      const plain = { ...sequence, rests: sequence.rests.map((rest) => (rest ? { ...rest, slide: false } : null)) };
      const { stem: unslid } = await renderStem(plain);
      expect(Array.from(unslid)).not.toEqual(Array.from(stem));
    }
  });
});
