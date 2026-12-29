/**
 * The live clock of a song whose tempo changes (#1828): the real clock worklet,
 * the main-thread fallback and MIDI clock out all run on the plan made from the
 * tempo map, and put the steps where an offline render puts them.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLICK_BPM, CLICK_TEMPO_MAP, expectedStepSeconds } from '@/arrangement/__tests__/clickTrack';
import { createArrangement, placeClip } from '@/arrangement/model';
import { createTempoMap, STEPS_PER_BEAT } from '@/arrangement/tempoMap';
import { arrangementStore } from '@/stores/songRecordStore';
import { tempoMapStore } from '@/stores/tempoMapStore';
import { transportMixStore } from '@/stores/transportMixStore';
import { playingTempo } from '@/sequencer/playingTempo';
import type { SongTempoMap } from '@/types/song';
import { buildClockPlan, PLAN_STEPS, plannedStepSeconds } from '../clockPlan';
import { MasterClockAdapter } from '../MasterClockAdapter';
import { SongClock } from '../songClock';

const SR = 48000;
const midi = vi.hoisted(() => ({ sent: [] as Array<{ status: number; at: number }> }));
vi.mock('../../MidiPortManager', () => ({
  midiPortManager: {
    selectOutput: vi.fn(), selectInput: vi.fn(), getOutputs: () => [],
    send: ([status]: number[], at: number) => { midi.sent.push({ status, at }); return true; },
    sendImmediate: () => true,
  },
}));

const song = (steps: number, over: object = {}) => ({
  ...placeClip(createArrangement(steps), { id: 'k', track: 'kick', patternSlot: 0, startStep: 0, lengthSteps: steps, loop: true }), ...over,
});
const map = createTempoMap({ tempo: CLICK_BPM, tempoMap: CLICK_TEMPO_MAP });

interface StepMsg { type: 'step'; step: number; audioTime: number; absStep: number }
class StubPort {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly steps: StepMsg[] = [];
  postMessage(data: unknown) {
    if ((data as StepMsg).type === 'step') this.steps.push({ ...(data as StepMsg) });
  }
  send(data: unknown) { this.onmessage?.({ data } as MessageEvent); }
}
class StubProcessor { readonly port = new StubPort(); }
type Worklet = StubProcessor & { process(i: Float32Array[][], o: Float32Array[][], p: object): boolean };
let Clock: new () => Worklet;

beforeAll(async () => {
  Object.assign(globalThis, {
    AudioWorkletProcessor: StubProcessor, sampleRate: SR, currentTime: 0, currentFrame: 0,
    registerProcessor: (_name: string, ctor: new () => Worklet) => { Clock = ctor; },
  });
  await import('../../../audio-worklets/clock-processor');
});

beforeEach(() => {
  transportMixStore.setTempo(CLICK_BPM);
  tempoMapStore.set(CLICK_TEMPO_MAP);
  arrangementStore.set(song(256));
});
afterEach(() => {
  tempoMapStore.set(null);
  playingTempo.set(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The worklet, with a song clock that hears its steps as the step handler does. */
function run(steps: number, { onStep }: { onStep?: (msg: StepMsg, songClock: SongClock) => void } = {}): StepMsg[] {
  const clock = new Clock();
  const send = (plan: { absStep: number; times: Float64Array } | null) =>
    clock.port.send({ type: 'setTiming', absStep: plan?.absStep, times: plan?.times ?? null });
  const songClock = new SongClock({ setTiming: send, isSlaveMode: () => false });
  clock.port.send({ type: 'setTempo', tempo: transportMixStore.getSnapshot().tempo });
  clock.port.send({ type: 'setSteps', steps: 16 });
  clock.port.send({ type: 'setLookahead', lookahead: 0.04 });
  send(songClock.planRun(0));
  clock.port.send({ type: 'start' });
  const out = [[new Float32Array(128)]];
  let heard = 0;
  for (let frame = 0; clock.port.steps.length < steps; frame += 128) {
    Object.assign(globalThis, { currentTime: frame / SR });
    clock.process([], out, {});
    for (; heard < clock.port.steps.length; heard++) {
      const msg = clock.port.steps[heard];
      if (onStep) onStep(msg, songClock);
      else songClock.onSongStep(arrangementStore.ref.current, msg.absStep, msg.absStep);
    }
  }
  return clock.port.steps.slice(0, steps);
}

describe('the clock worklet on a tempo map', () => {
  it('puts every step of the click track on the offline time, to a sample', () => {
    const expected = expectedStepSeconds(256);
    const steps = run(256);
    steps.forEach((msg, i) => {
      expect(msg.absStep).toBe(i);
      expect(Math.abs(msg.audioTime - expected[i]) * SR).toBeLessThan(1);
    });
  });

  it('goes back to the first tempo as the song starts over, and round its loop braces', () => {
    const loops = 3;
    arrangementStore.set(song(256, { range: { startStep: 48, endStep: 80, mode: 'loop' } }));
    const steps = run(48 + 32 * loops, {
      onStep: ({ absStep }, songClock) => {
        const pos = absStep < 80 ? absStep : 48 + ((absStep - 48) % 32);
        songClock.onSongStep(arrangementStore.ref.current, pos, absStep);
      },
    });
    const at = expectedStepSeconds(80);
    const loop = at[80] - at[48];
    steps.forEach(({ absStep, audioTime }) => {
      const pass = absStep < 48 ? 0 : Math.floor((absStep - 48) / 32);
      expect(Math.abs(audioTime - (at[absStep - pass * 32] + pass * loop)) * SR).toBeLessThan(1);
    });
  });

  it('takes a tempo event added while it plays, and lets go of it when the song has none', () => {
    const steps = run(64, {
      onStep: ({ absStep }, songClock) => {
        if (absStep === 0) tempoMapStore.set({ tempo: [{ id: 'x', beat: 4, bpm: 60, curve: 'step' }], meter: [] });
        if (absStep === 40) tempoMapStore.set(null);
        songClock.onSongStep(arrangementStore.ref.current, absStep, absStep);
      },
    });
    const lasts = (i: number) => steps[i + 1].audioTime - steps[i].audioTime;
    expect(lasts(8)).toBeCloseTo(0.125, 4);
    expect(lasts(30)).toBeCloseTo(0.25, 4);
    expect(lasts(50)).toBeCloseTo(0.125, 4);
  });
});

describe('a clock plan', () => {
  it('swings every pair of steps inside the map', () => {
    const swing = 0.6;
    const plan = buildClockPlan({ map, arrangement: song(256), pos: 0, absStep: 0, swing });
    for (let step = 0; step < 250; step++) {
      const at = step % 2 ? step + swing / 2 : step;
      expect(plan.times[step]).toBeCloseTo(map.beatToSeconds(at / STEPS_PER_BEAT), 9);
      expect(plan.straightAt(step)).toBeCloseTo(map.beatToSeconds(step / STEPS_PER_BEAT), 9);
    }
    expect(plannedStepSeconds(plan, PLAN_STEPS)).toBeNull();
  });

  it('is not made for a song without tempo events, nor in slave mode', () => {
    const setTiming = vi.fn();
    tempoMapStore.set({ tempo: [], meter: [{ id: 'm', bar: 1, numerator: 3, denominator: 4 }] });
    const songClock = new SongClock({ setTiming, isSlaveMode: () => false });
    expect(songClock.planRun(0)).toBeNull();
    expect(songClock.onSongStep(arrangementStore.ref.current, 0, 0)).toBeNull();
    tempoMapStore.set(CLICK_TEMPO_MAP);
    const slave = new SongClock({ setTiming, isSlaveMode: () => true });
    expect(slave.onSongStep(arrangementStore.ref.current, 0, 0)).toBeNull();
    expect(setTiming).not.toHaveBeenCalled();
  });

  it('says what tempo plays now, for what is synced to it', () => {
    const songClock = new SongClock({ setTiming: vi.fn(), isSlaveMode: () => false });
    songClock.onSongStep(arrangementStore.ref.current, 100, 100);
    expect(playingTempo.get()).toBe(90);
    songClock.offSong();
    expect(playingTempo.get()).toBe(CLICK_BPM);
  });
});

describe('MIDI clock out on a tempo map', () => {
  /** Plays `steps` steps of the song through the master clock on the main-thread timer; returns pulses and step times. */
  async function play(tempoMap: SongTempoMap, steps: number, during?: (absStep: number, master: MasterClockAdapter) => void) {
    vi.useFakeTimers();
    midi.sent.length = 0;
    tempoMapStore.set(tempoMap);
    vi.stubGlobal('navigator', { ...navigator, userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15', vendor: 'Apple Computer, Inc.' });
    let now = 0;
    vi.stubGlobal('performance', { now: () => now });
    const context = { get currentTime() { return now / 1000; }, state: 'running', sampleRate: SR, destination: {} } as unknown as AudioContext;
    const songClock = new SongClock({ setTiming: (plan) => master.setTiming(plan), isSlaveMode: () => false });
    const master: MasterClockAdapter = new MasterClockAdapter(
      context, CLICK_BPM, 0, 16, 'out', () => null, songClock.planRun,
    );
    const times: number[] = [];
    master.onStep((_step, audioTime, absStep) => {
      times[absStep] = audioTime;
      songClock.onSongStep(arrangementStore.ref.current, absStep, absStep);
      during?.(absStep, master);
    });
    master.start();
    await vi.advanceTimersByTimeAsync(0);
    while (times.length <= steps) {
      now += 5;
      await vi.advanceTimersByTimeAsync(5);
    }
    master.dispose();
    vi.unstubAllGlobals();
    return { times, pulses: midi.sent.filter((m) => m.status === 0xf8).map((m) => m.at / 1000) };
  }

  it('sends 24 pulses per quarter note between every two bar lines, evenly placed', async () => {
    const meters: SongTempoMap = {
      ...CLICK_TEMPO_MAP,
      meter: [{ id: 'm', bar: 5, numerator: 3, denominator: 4 }, { id: 'n', bar: 9, numerator: 4, denominator: 4 }],
    };
    const { times, pulses } = await play(meters, 224);
    const bars = createTempoMap({ tempo: CLICK_BPM, tempoMap: meters });
    for (let bar = 0; bars.barStartStep(bar + 1) <= 224; bar++) {
      const [from, to] = [bars.barStartStep(bar), bars.barStartStep(bar + 1)];
      const inBar = pulses.filter((at) => at >= times[from] - 1e-4 && at < times[to] - 1e-4);
      expect(inBar).toHaveLength(24 * ((to - from) / 4));
      expect(inBar[0]).toBeCloseTo(times[from], 4);
    }
    // Inside the ramp too, a pulse is where its beat is.
    pulses.slice(0, 1200).forEach((at, n) => expect(at).toBeCloseTo(times[0] + bars.beatToSeconds(n / 24), 3));
  });

  it('keeps the count when the song has one tempo and it is changed while playing', async () => {
    const { times, pulses } = await play({ tempo: [], meter: [] }, 96, (absStep, master) => {
      if (absStep === 20) master.setTempo(150);
    });
    for (let step = 32; step < 96; step += 16) {
      expect(pulses.filter((at) => at >= times[step] - 1e-4 && at < times[step + 16] - 1e-4)).toHaveLength(96);
    }
  });
});
