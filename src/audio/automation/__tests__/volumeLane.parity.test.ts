/**
 * A 303 volume lane, live against the stem (#1820).
 *
 * The live side is the app's own step path (`triggerSynths`, then
 * `playAutomation`) with the real manager, oscillators and scheduler. The
 * records they post are replayed as the worklet applies them: on their frame,
 * or at the next block when that has passed, in push order within a frame. The
 * clock posts a step early, so a knob re-sent without a time would land inside
 * the step before and overwrite its lane value.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioEngine, Bass2Params, Note, PartSequence, Pattern, SynthParams, UnifiedAutomationLane } from '@/types';
import { Open303Manager } from '@/engines/Open303Manager';
import { Open303Oscillator } from '@/engines/Open303Oscillator';
import { OPEN303_PARAM_IDS } from '@/audio-worklets/open303/shared';
import { OfflineOpen303Engine, stepStartFrame, type Offline303Params } from '@/audio/offline/OfflineOpen303Engine';
import { createPlaySynth } from '@/hooks/audioEngine/audioPlayback/playSynth';
import { playAutomation } from '@/hooks/stepHandler/playAutomation';
import { triggerSynths } from '@/hooks/stepHandler/triggerSynths';
import type { StepContext } from '@/hooks/stepHandler/stepContext';
import { NO_STEP_LOCKS } from '@/hooks/stepHandler/stepLocks';
import { STEP_LOOKAHEAD_MAX_MS, STEP_LOOKAHEAD_MS } from '@/shared/rt/clock';
import { createStem303Renderer, part303OfflineParams } from '@/utils/stemExport303';
import { AutomationScheduler } from '../AutomationScheduler';

const STEPS = 16;
const TEMPO = 120;
const STEP = 60 / TEMPO / 4;
const RATE = 44100;
const BLOCK = 128;
/** The level tolerance of docs/audio-engine/303-render-vs-live.md. */
const STEP_RMS_TOLERANCE_DB = 0.1;

const SYNTH = {
  waveform: '303-saw', pitch: 0, filterCutoff: 1600, filterResonance: 10, filterMode: 0, attack: 0.01, decay: 0.6,
  sustain: 0, release: 0.1, length: STEP, volume: 0.8, delayTime: 0, delayFeedback: 0, delayMix: 0, model303: 'stock-open303',
} as SynthParams;
const BASS2 = {
  waveform: '303-saw', pitch: 0, cutoff: 1600, resonance: 10, filterMode: 0, envMod: 0.5, accent: 0.5, decay: 0.6,
  volume: 0.8, drive: 0, model303: 'stock-open303',
} as Bass2Params;

/** A rest every fourth step: the voice gets no knobs there, so the lane alone moves it. */
const LINE: PartSequence = {
  steps: Array.from({ length: STEPS }, (_, i): Note | null => (i % 4 === 3 ? null : { note: i % 2 ? 'C2' : 'G1', velocity: 0.7, length: 1 })),
};
const SILENT: PartSequence = { steps: Array<Note | null>(STEPS).fill(null) };

const VOICES = [
  { track: 'partA', target: 'synthA', voice: 'lead303', patch: SYNTH },
  { track: 'partB', target: 'synthB', voice: 'bass1', patch: SYNTH },
  { track: 'bass2', target: 'bass2', voice: 'bass2', patch: BASS2 },
] as const;
type Voice = (typeof VOICES)[number];

const volumeLane = (target: Voice['target'], interpolation: 'step' | 'linear', points: Array<[number, number]>): UnifiedAutomationLane => ({
  id: `lane-volume-${target}`, target, parameter: 'volume', name: 'volume', points: points.map(([step, value]) => ({ step, value })),
  interpolation, source: 'recorded', scope: 'song', enabled: true,
});

type Sent =
  | { kind: 'param'; id: number; value: number; frame: number; posted: number }
  | { kind: 'on' | 'off'; note: number; velocity: number; frame: number; posted: number };

const frameAt = (time: number | undefined) => Math.round((time ?? 0) * RATE);

const fakeParam = () => ({ setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() });

/** A real manager whose voices record what they would post to their worklets. */
function liveManager() {
  const clock = { currentTime: 0 };
  const manager = new Open303Manager();
  const sent: Record<Voice['voice'], Sent[]> = { bass1: [], bass2: [], lead303: [] };
  const strips: Record<string, { gain: { gain: ReturnType<typeof fakeParam> } }> = {};
  const internals = manager as unknown as Record<string, unknown>;
  for (const { voice } of VOICES) {
    const osc = new Open303Oscillator();
    Object.assign(osc, { workletNode: {}, isReady: true });
    const route = (osc as unknown as { events: Record<'param' | 'noteOn' | 'noteOff', (...args: never[]) => boolean> }).events;
    vi.spyOn(route, 'param').mockImplementation(((id: number, value: number, time?: number) => {
      sent[voice].push({ kind: 'param', id, value, frame: frameAt(time), posted: clock.currentTime });
      return true;
    }) as never);
    vi.spyOn(route, 'noteOn').mockImplementation(((note: number, velocity: number, time?: number) => {
      sent[voice].push({ kind: 'on', note, velocity, frame: frameAt(time), posted: clock.currentTime });
      return true;
    }) as never);
    vi.spyOn(route, 'noteOff').mockImplementation(((note: number, time?: number) => {
      sent[voice].push({ kind: 'off', note, velocity: 0, frame: frameAt(time), posted: clock.currentTime });
      return true;
    }) as never);
    internals[voice] = osc;
    internals[`${voice}Ready`] = true;
    strips[voice] = { dry: { gain: fakeParam() }, wet: { gain: fakeParam() }, gain: { gain: fakeParam() }, panner: null } as never;
  }
  Object.assign(internals, { audioContext: clock, strips, isReady: true });
  return { manager, clock, sent, strips };
}

/** Run the step path over the whole pattern, each step posted `lookahead` ahead of its time. */
function playLive(
  { track, patch }: Voice,
  sequence: PartSequence,
  lanes: UnifiedAutomationLane[],
  lookahead: number,
  timeOf: (step: number) => number = (step) => lookahead + step * STEP,
) {
  const { manager, clock, sent, strips } = liveManager();
  const context = clock as unknown as AudioContext;
  const playSynth = createPlaySynth(context, {
    masterGainRef: { current: {} }, open303ManagerRef: { current: manager }, bassSidechainEQBusRef: { current: null },
    singingVoiceManagerRef: { current: null },
  } as unknown as Parameters<typeof createPlaySynth>[1]);
  // The engine's public argument order: tuning before noteParams (`engineApiBuilder.ts`).
  const enginePlaySynth: AudioEngine['playSynth'] = (p, note, time, length, stepTime, slideFrom, part, tuning, noteParams) =>
    playSynth(p, note, time, length, stepTime, slideFrom, part, noteParams, tuning);
  const scheduler = new AutomationScheduler(context, manager);
  const pattern = { partA: SILENT, partB: SILENT, bass2: SILENT, [track]: sequence } as unknown as Pattern;

  for (let step = 0; step < STEPS; step++) {
    const time = timeOf(step);
    clock.currentTime = time - lookahead;
    const ctx = {
      audioEngine: { playSynth: enginePlaySynth, open303Engine: manager }, step, absStep: step, time, stepTime: STEP,
      meter: { stepCount: STEPS }, pattern, trackStep: () => step, currentScale: null, lanePatternIndex: 0,
      laneSongStep: undefined, clipLayer: lanes, locks: NO_STEP_LOCKS, lockEdges: {},
      synthA: patch, synthB: patch, bass2: track === 'bass2' ? patch : BASS2, lastFreq: {},
    } as unknown as StepContext;
    triggerSynths(ctx);
    playAutomation(ctx, { automationScheduler: scheduler, activeSamplerBank: 0, onParamChange: undefined, lockParts: [] });
  }
  return { sent, strips, origin: frameAt(timeOf(0)) };
}

const FIELD_OF_ID = new Map(
  Object.entries(OPEN303_PARAM_IDS).map(([setter, id]) => [id, `${setter[3].toLowerCase()}${setter.slice(4)}` as keyof Offline303Params]),
);

/** The records played through the voice as the worklet would, from frame `origin`. */
function renderLive(records: Sent[], origin: number, initial: Partial<Offline303Params>): Float32Array {
  const due = records
    .map((r) => ({ ...r, at: Math.max(r.frame, Math.ceil(frameAt(r.posted) / BLOCK) * BLOCK) - origin }))
    .sort((a, b) => a.at - b.at); // stable: push order within a frame
  const total = stepStartFrame(STEPS, STEP, RATE, true);
  const engine = new OfflineOpen303Engine(RATE, 'stock-open303', initial);
  const out = new Float32Array(total);
  let held = -1;
  let next = 0;
  let frame = 0;
  while (frame < total) {
    for (; next < due.length && due[next].at <= frame; next++) {
      const r = due[next];
      if (r.kind === 'param') {
        const field = FIELD_OF_ID.get(r.id);
        if (field) engine.setParams({ [field]: r.value });
      } else if (r.kind === 'on') {
        if (held >= 0) engine.noteOff(held); // hyphon::MonoNoteEngine
        engine.noteOn(r.note, r.velocity);
        held = r.note;
      } else if (held === r.note) {
        engine.noteOff(r.note);
        held = -1;
      }
    }
    const end = Math.min(total, frame + BLOCK, next < due.length ? due[next].at : total);
    const block = new Float32Array(end - frame);
    engine.process(block, block.length);
    out.set(block, frame);
    frame = end;
  }
  return out;
}

function stepRmsDb(samples: Float32Array): number[] {
  return Array.from({ length: STEPS }, (_, step) => {
    const a = stepStartFrame(step, STEP, RATE, true);
    const z = stepStartFrame(step + 1, STEP, RATE, true);
    let sum = 0;
    for (let i = a; i < z; i++) sum += samples[i] * samples[i];
    return 10 * Math.log10(sum / (z - a) || 1e-20);
  });
}

async function renderStem({ track, patch }: Voice, sequence: PartSequence, lanes: UnifiedAutomationLane[]) {
  const renderer = createStem303Renderer({
    tempo: TEMPO, sampleRate: RATE, lanes, laneTimeline: { totalSteps: STEPS, stepCount: STEPS, songMode: false },
  });
  const buffer = await renderer.render({
    track, params: patch, sequence, noteFxActive: false, generic: () => Promise.reject(new Error('the generic synth was used')),
  } as Parameters<typeof renderer.render>[0]);
  return buffer.getChannelData(0);
}

// No worker answers here: the stem renderer then runs in-process.
beforeEach(() => {
  vi.stubGlobal('Worker', undefined);
  vi.stubGlobal('OfflineAudioContext', class {
    createBuffer(channels: number, length: number, sampleRate: number) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { length, sampleRate, numberOfChannels: channels, duration: length / sampleRate, getChannelData: (ch: number) => data[ch] };
    }
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('a 303 volume lane is as loud live as in the stem', () => {
  it.each(VOICES)('control: $target without a lane matches, so the replay is not the difference', async (voice) => {
    const { sent, origin } = playLive(voice, LINE, [], STEP_LOOKAHEAD_MS / 1000);
    const live = stepRmsDb(renderLive(sent[voice.voice], origin, part303OfflineParams(voice.track, voice.patch)));
    const stem = stepRmsDb(await renderStem(voice, LINE, []));
    live.forEach((level, step) => {
      expect(Math.abs(level - stem[step]), `step ${step}`).toBeLessThanOrEqual(STEP_RMS_TOLERANCE_DB);
    });
  });

  const shapes = [
    ['a fade', 'linear', [[0, 0.9], [15, 0.15]]],
    ['jumps', 'step', [[0, 0.3], [5, 1], [9, 0.45]]],
  ] as const;

  describe.each(VOICES)('$target', (voice) => {
    for (const [name, interpolation, points] of shapes) {
      it.each([STEP_LOOKAHEAD_MS, STEP_LOOKAHEAD_MAX_MS])(`${name}, posted %i ms early`, async (ms) => {
        const lanes = [volumeLane(voice.target, interpolation, points.map(([s, v]) => [s, v]))];
        const { sent, strips, origin } = playLive(voice, LINE, lanes, ms / 1000);
        const live = stepRmsDb(renderLive(sent[voice.voice], origin, part303OfflineParams(voice.track, voice.patch)));
        const stem = stepRmsDb(await renderStem(voice, LINE, lanes));

        live.forEach((level, step) => {
          expect(Math.abs(level - stem[step]), `step ${step}: live ${level.toFixed(2)} dB, stem ${stem[step].toFixed(2)} dB`)
            .toBeLessThanOrEqual(STEP_RMS_TOLERANCE_DB);
        });
        // Once, in the voice: the strip's gain is the mute.
        expect(strips[voice.voice].gain.gain.setValueAtTime).not.toHaveBeenCalled();
        expect(strips[voice.voice].gain.gain.linearRampToValueAtTime).not.toHaveBeenCalled();
      });
    }
  });

  // SYNTH A / B only: the step handler gives BASS 2 no microtiming or retrigger.
  it.each(VOICES.slice(0, 2))('$target: a ratcheted, late step keeps the lane value: no knob lands after it', (voice) => {
    const late: PartSequence = {
      steps: LINE.steps.map((n) => (n ? { ...n, microtiming: 0.25, retrigger: 3 } : null)),
    };
    const { sent } = playLive(voice, late, [volumeLane(voice.target, 'step', [[0, 0.3]])], STEP_LOOKAHEAD_MS / 1000);
    const volume = sent[voice.voice]
      .filter((r) => r.kind === 'param' && r.id === OPEN303_PARAM_IDS.setVolume)
      .sort((a, b) => a.frame - b.frame) as Array<Extract<Sent, { kind: 'param' }>>;
    const byFrame = new Map(volume.map((r) => [r.frame, r.value])); // the last push on a frame wins
    expect([...byFrame.values()]).toEqual(Array<number>(STEPS).fill(0.3));
  });
});

describe('Open303Manager: a volume lane is applied once, by the voice', () => {
  // The strip's gain is the mute: a lane there would unmute the part, and leave
  // it at the lane's last value, since no note re-sends the strip.
  const stripWrites = (strip: { gain: { gain: ReturnType<typeof fakeParam> } }) =>
    strip.gain.gain.setValueAtTime.mock.calls.length + strip.gain.gain.linearRampToValueAtTime.mock.calls.length;

  it.each(VOICES)('$voice: a lane value is one record on its frame, and the strip is left alone', ({ voice }) => {
    const { manager, sent, strips } = liveManager();
    manager.scheduleParamAtTime(voice, 'setVolume', 0.4, 1);
    expect(sent[voice]).toEqual([{ kind: 'param', id: OPEN303_PARAM_IDS.setVolume, value: 0.4, frame: RATE, posted: 0 }]);
    expect(stripWrites(strips[voice])).toBe(0);
  });

  it('a ramp reaches its target through the voice, not the strip', () => {
    const { manager, sent, strips } = liveManager();
    manager.scheduleParamRamp('bass1', 'setVolume', 0.2, 0.8, 1, 2);
    expect(sent.bass1.at(-1)).toMatchObject({ id: OPEN303_PARAM_IDS.setVolume, value: 0.8, frame: 2 * RATE });
    expect(stripWrites(strips.bass1)).toBe(0);
  });
});
