import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useStepHandler } from '../useStepHandler';
import type { Note, Pattern, PartSequence, SongModulation } from '../../types';
import type { TrackKey } from '../../constants/appDefaults';
import type { PlayRest303Fn } from '../audioEngine/audioPlayback/types';
import { setLocks } from '../../sequencer/paramLocks/locks';
import { automationStore } from '../../stores/automationStore';
import { modulationStore } from '../../stores/modulationStore';
import { AutomationScheduler } from '../../audio/automation/AutomationScheduler';
import { transportMixStore } from '../../stores/transportMixStore';
import { resolveSongMeter } from '../../utils/songMeter';
import { createArrangement, songStructureToArrangement } from '@/arrangement/model';

/**
 * Trigger dispatch for the sequencer's eight tracks.
 *
 * Diagnosis note: this suite passes even when the app is badly broken — with the
 * Open303/Prophecy worklets failing to instantiate, `useStepHandler` still calls
 * `playSynth`/`playDrum` for every armed step and the voices merely degrade to a
 * JS fallback. It is here to keep dispatch honest while the engine layer is
 * changed, NOT as the regression guard for that bug (see
 * Open303Oscillator.readiness.test.ts).
 */

const NUM_STEPS = 32;

const emptySeq = (): PartSequence => ({
  steps: Array.from({ length: NUM_STEPS }, () => null as Note | null),
});

/** A pattern with exactly one note on step 0 of every track. */
function patternArmedOnStepZero(): Pattern {
  const armed = (): PartSequence => {
    const seq = emptySeq();
    seq.steps[0] = { note: 'C3', velocity: 1, length: 1 };
    return seq;
  };
  return {
    partA: armed(),
    partB: armed(),
    bass2: armed(),
    kick: armed(),
    snare: armed(),
    closedHat: armed(),
    openHat: armed(),
    sampler: Array.from({ length: 8 }, (_, i) => (i === 0 ? armed() : emptySeq())),
  } as unknown as Pattern;
}

const ref = <T,>(current: T) => ({ current });

function makeEngine() {
  return {
    context: { currentTime: 0, sampleRate: 48000 },
    playSynth: vi.fn(),
    playDrum: vi.fn(),
    playSampler: vi.fn(),
    stopTrackNotes: vi.fn(),
    open303Engine: null,
    updateSamplerVoiceParams: vi.fn(),
  };
}

function makeOptions(engine: ReturnType<typeof makeEngine>, pattern: Pattern) {
  const trackStorage = {} as Record<TrackKey, (PartSequence | PartSequence[] | null)[]>;
  return {
    audioEngine: engine as never,
    tempo: 120,
    onParamChange: undefined,
    currentStepRef: ref(-1),
    sequencerRef: ref(null),
    patternRef: ref(pattern),
    lastFreqRef: ref({} as Record<string, number>),
    lastSamplerMidiRef: ref({} as Record<number, number>),
    lastSamplerFormantRef: ref({} as Record<number, number>),
    synthARef: ref({ waveform: 'sawtooth' } as never),
    synthBRef: ref({ waveform: 'sawtooth' } as never),
    bass2Ref: ref({ waveform: 'sawtooth', cutoff: 0.5, resonance: 0.5, decay: 0.3, volume: 0.8 } as never),
    kickRef: ref({}),
    snareRef: ref({}),
    closedHatRef: ref({}),
    openHatRef: ref({}),
    currentScaleRef: ref(null),
    samplerRef: ref(Array.from({ length: 8 }, () => ({})) as never),
    samplerVoiceParamsRef: ref({
      drive: 0, rootNote: 60, coarseTune: 0, fineTune: 0, formantShift: 0,
      attack: 0.01, decay: 0.2, stretchProfile: 'vocal', stretchMode: 'Time',
      lockToSequencer: false,
    } as never),
    activeSamplerBankRef: ref(0),
    sliceHighlightRef: ref(null),
    isSongModeActiveRef: ref(false),
    arrangementRef: ref(createArrangement(32)),
    songMeasureRef: ref(0),
    isFirstStepRef: ref(true),
    trackStorageRef: ref(trackStorage),
    setCurrentSongMeasure: vi.fn(),
  } as unknown as Parameters<typeof useStepHandler>[0];
}

describe('useStepHandler trigger dispatch', () => {
  it('fires exactly one trigger per armed track on the armed step', () => {
    const engine = makeEngine();
    const { result } = renderHook(() =>
      useStepHandler(makeOptions(engine, patternArmedOnStepZero())),
    );

    result.current.onStep(0, 1.0);

    const synthTracks = engine.playSynth.mock.calls.map((c): unknown => c[6]);
    expect(synthTracks).toEqual(expect.arrayContaining(['partA', 'partB', 'bass2']));
    expect(synthTracks).toHaveLength(3);

    const drums = engine.playDrum.mock.calls.map((c): unknown => c[0]);
    // openHat armed on this step suppresses closedHat by design.
    expect(drums).toEqual(expect.arrayContaining(['kick', 'snare', 'openHat']));

    expect(engine.playSampler).toHaveBeenCalledTimes(1);
  });

  it('a drum step\'s pan rides with its note; an unpanned step sends the bare note', () => {
    const engine = makeEngine();
    const pattern = patternArmedOnStepZero();
    pattern.snare.steps[0] = { note: 'C3', velocity: 1, length: 1, pan: -0.6 };
    const { result } = renderHook(() => useStepHandler(makeOptions(engine, pattern)));

    result.current.onStep(0, 1.0);

    const noteFor = (sound: string): unknown => engine.playDrum.mock.calls.find((c) => c[0] === sound)?.[5];
    expect(noteFor('snare')).toEqual({ note: 'C3', pan: -0.6 });
    expect(noteFor('kick')).toBe('C3');
  });

  it('fires nothing on a step where no track is armed', () => {
    const engine = makeEngine();
    const { result } = renderHook(() =>
      useStepHandler(makeOptions(engine, patternArmedOnStepZero())),
    );

    result.current.onStep(5, 1.0);

    expect(engine.playSynth).not.toHaveBeenCalled();
    expect(engine.playDrum).not.toHaveBeenCalled();
    expect(engine.playSampler).not.toHaveBeenCalled();
  });
});

describe('useStepHandler pattern length and per-track loops', () => {
  afterEach(() => transportMixStore.reset());

  /** bass2 and closedHat armed on step 0 only; everything else empty. */
  function bassAndHatPattern(): Pattern {
    const armed = (): PartSequence => {
      const seq = emptySeq();
      seq.steps[0] = { note: 'C2', velocity: 1, length: 1 };
      return seq;
    };
    return {
      partA: emptySeq(), partB: emptySeq(), bass2: armed(), kick: emptySeq(),
      snare: emptySeq(), closedHat: armed(), openHat: emptySeq(),
      sampler: Array.from({ length: 8 }, () => emptySeq()),
    } as unknown as Pattern;
  }

  /** Feed `count` clock ticks for a `stepCount`-step pattern; return abs steps that fired each track. */
  function drive(onStep: (step: number, time: number, abs: number) => void, engine: ReturnType<typeof makeEngine>, stepCount: number, count: number) {
    const hats: number[] = [];
    const bass: number[] = [];
    for (let abs = 0; abs < count; abs++) {
      const synthBefore = engine.playSynth.mock.calls.length;
      const drumBefore = engine.playDrum.mock.calls.length;
      onStep(abs % stepCount, 1 + abs * 0.125, abs);
      if (engine.playSynth.mock.calls.slice(synthBefore).some((c) => c[6] === 'bass2')) bass.push(abs);
      if (engine.playDrum.mock.calls.slice(drumBefore).some((c) => c[0] === 'closedHat')) hats.push(abs);
    }
    return { hats, bass };
  }

  it('wraps a 16-step pattern on the clock step', () => {
    transportMixStore.applyMeter(resolveSongMeter({ stepCount: 16 }));
    const engine = makeEngine();
    const { result } = renderHook(() => useStepHandler(makeOptions(engine, bassAndHatPattern())));
    const { bass, hats } = drive(result.current.onStep, engine, 16, 48);
    expect(bass).toEqual([0, 16, 32]);
    expect(hats).toEqual([0, 16, 32]);
  });

  it('loops a 12-step hat against a 16-step bass without drift', () => {
    transportMixStore.applyMeter(resolveSongMeter({ stepCount: 16, trackLengths: { closedHat: 12 } }));
    const engine = makeEngine();
    const { result } = renderHook(() => useStepHandler(makeOptions(engine, bassAndHatPattern())));
    const { bass, hats } = drive(result.current.onStep, engine, 16, 48);
    expect(bass).toEqual([0, 16, 32]);
    expect(hats).toEqual([0, 12, 24, 36]);
  });

  it('re-anchors track loops at each Song Mode measure', () => {
    transportMixStore.applyMeter(resolveSongMeter({ stepCount: 16, trackLengths: { closedHat: 12 } }));
    const engine = makeEngine();
    const pattern = bassAndHatPattern();
    const options = makeOptions(engine, pattern) as unknown as Record<string, { current: unknown }>;
    const storage = {} as Record<TrackKey, (PartSequence | PartSequence[] | null)[]>;
    for (const key of ['partA', 'partB', 'bass2', 'kick', 'snare', 'closedHat', 'openHat'] as const) storage[key] = [pattern[key]];
    storage.sampler = [pattern.sampler];
    const slot0 = { partA: 0, partB: 0, bass2: 0, kick: 0, snare: 0, closedHat: 0, openHat: 0, sampler: 0 };
    options.isSongModeActiveRef.current = true;
    // A v4 two-measure song, migrated: one clip per cell.
    options.arrangementRef.current = songStructureToArrangement([slot0, slot0], 16);
    options.trackStorageRef.current = storage;
    const { result } = renderHook(() => useStepHandler(options as unknown as Parameters<typeof useStepHandler>[0]));
    const { hats } = drive(result.current.onStep, engine, 16, 32);
    expect(hats).toEqual([0, 12, 16, 28]);
  });
});

describe('useStepHandler imported rest steps (divergence 2)', () => {
  afterEach(() => transportMixStore.reset());

  const rest = { note: 'G2', velocity: 1, length: 0.5 };

  function restPattern(): Pattern {
    const withRests = (): PartSequence => ({ ...emptySeq(), rests: emptySeq().steps.map((_, i) => (i === 1 ? rest : null)) });
    return {
      partA: withRests(), partB: emptySeq(), bass2: withRests(), kick: emptySeq(),
      snare: emptySeq(), closedHat: emptySeq(), openHat: emptySeq(),
      sampler: Array.from({ length: 8 }, () => emptySeq()),
    } as unknown as Pattern;
  }

  it('an empty step with rest data sends its rest at the step\'s time, with the step length', () => {
    const engine = { ...makeEngine(), playRest303: vi.fn<PlayRest303Fn>() };
    const { result } = renderHook(() => useStepHandler(makeOptions(engine, restPattern())));
    result.current.onStep(1, 2.5);
    const calls = engine.playRest303.mock.calls.map((c) => [c[1], c[2], c[3], c[4], c[5]]);
    expect(calls).toEqual(expect.arrayContaining([
      ['G2', 2.5, 0.5, 60 / 120 / 4, 'partA'],
      ['G2', 2.5, 0.5, 60 / 120 / 4, 'bass2'],
    ]));
    expect(calls).toHaveLength(2);
    // partA's velocity rides with the step params, as a note's does.
    expect(engine.playRest303.mock.calls.find((c) => c[5] === 'partA')?.[6]).toMatchObject({ velocity: 1 });
    expect(engine.playRest303.mock.calls.map((c) => c[7])).toEqual([false, false]);
    expect(engine.playSynth).not.toHaveBeenCalled();
  });

  it('a sliding rest passes its slide flag on', () => {
    const engine = { ...makeEngine(), playRest303: vi.fn<PlayRest303Fn>() };
    const pattern = restPattern();
    pattern.bass2 = { ...pattern.bass2, rests: pattern.bass2.rests!.map((r) => (r ? { ...r, slide: true } : null)) };
    const { result } = renderHook(() => useStepHandler(makeOptions(engine, pattern)));
    result.current.onStep(1, 2.5);
    expect(engine.playRest303.mock.calls.map((c) => [c[5], c[7]])).toEqual(expect.arrayContaining([['partA', false], ['bass2', true]]));
  });

  it('a note drawn over the rest plays instead; a step without rest data sends nothing', () => {
    const engine = { ...makeEngine(), playRest303: vi.fn<PlayRest303Fn>() };
    const pattern = restPattern();
    pattern.partA.steps[1] = { note: 'C3', velocity: 1, length: 1 };
    const { result } = renderHook(() => useStepHandler(makeOptions(engine, pattern)));
    result.current.onStep(1, 1);
    expect(engine.playRest303.mock.calls.map((c) => c[5])).toEqual(['bass2']);
    result.current.onStep(2, 1);
    expect(engine.playRest303).toHaveBeenCalledTimes(1);
  });

  it('a 12-step pattern loops its rests on its own length', () => {
    transportMixStore.applyMeter(resolveSongMeter({ stepCount: 12 }));
    const engine = { ...makeEngine(), playRest303: vi.fn<PlayRest303Fn>() };
    const { result } = renderHook(() => useStepHandler(makeOptions(engine, restPattern())));
    for (let abs = 0; abs < 26; abs++) result.current.onStep(abs % 12, abs, abs);
    expect(engine.playRest303.mock.calls.filter((c) => c[5] === 'bass2').map((c) => c[2])).toEqual([1, 13, 25]);
  });

  it('an engine without playRest303 (no 303 route) is unaffected', () => {
    const engine = makeEngine();
    const { result } = renderHook(() => useStepHandler(makeOptions(engine, restPattern())));
    expect(() => result.current.onStep(1, 1)).not.toThrow();
    expect(engine.playSynth).not.toHaveBeenCalled();
  });
});

describe('useStepHandler parameter locks', () => {
  const NOTE: Note = { note: 'C3', velocity: 1, length: 1 };

  function lockedPattern(): Pattern {
    const pattern = patternArmedOnStepZero();
    const everyStep = (): PartSequence => ({ steps: Array.from({ length: NUM_STEPS }, () => ({ ...NOTE })) });
    pattern.partA = setLocks('partA', everyStep(), 'filterCutoff', [[0, 0.9], [4, 0.1], [8, 0.65]]);
    pattern.kick = setLocks('kick', everyStep(), 'volume', [[1, 0.25]]);
    pattern.sampler[0] = setLocks('sampler', everyStep(), 'volume', [[2, 0.5]]);
    return pattern;
  }

  function play(steps: number[], change: (options: Parameters<typeof useStepHandler>[0]) => void = () => {}) {
    const engine = makeEngine();
    const options = makeOptions(engine, lockedPattern());
    options.synthARef.current = { waveform: '303-saw', filterCutoff: 1600, filterResonance: 10 } as never;
    options.kickRef.current = { volume: 1 } as never;
    options.samplerRef.current = Array.from({ length: 8 }, () => ({ volume: 1 })) as never;
    const scheduleStep = vi.fn();
    options.automationSchedulerRef = ref({ scheduleStep, beginStep: () => null } as never);
    change(options);
    const { result } = renderHook(() => useStepHandler(options));
    for (const step of steps) result.current.onStep(step, 1 + step * 0.125);
    const lead = engine.playSynth.mock.calls.filter((c) => c[6] === 'partA');
    return { engine, options, lead, scheduleStep };
  }

  it('a note plays the patch with its step\'s locks; the patch itself never changes', () => {
    const { lead, options } = play([0, 1, 4, 5]);
    expect(lead.map((c) => (c[0] as { filterCutoff: number }).filterCutoff)).toEqual([7200, 1600, 800, 1600]);
    expect(options.synthARef.current).toMatchObject({ filterCutoff: 1600 });
  });

  it('knobs reach the voice on the step\'s frame where a lock starts or ends, ahead of it elsewhere', () => {
    const { lead } = play([0, 1, 2]);
    const at = lead.map((c) => c.find((a: unknown): a is { knobsAt?: number } => typeof a === 'object' && a !== null && 'knobsAt' in a)?.knobsAt);
    expect(at).toEqual([1, 1.125, undefined]);
  });

  it('hands every step\'s locks to the one scheduler, lanes or not, playback on or off', () => {
    for (const enabled of [true, false]) {
      automationStore.setPlaybackEnabled(enabled);
      const { scheduleStep } = play([0, 1]);
      expect(scheduleStep.mock.calls.map((c) => (c[1] as Array<{ target: string; locks: unknown }>)[0])).toEqual([
        expect.objectContaining({ target: 'synthA', locks: { filterCutoff: 0.9 } }),
        expect.objectContaining({ target: 'synthA', locks: null }),
      ]);
    }
    automationStore.reset();
  });

  it('notes play a modulated knob where the modulator has it, over the lock and the lane', () => {
    // A square at its top all through.
    const modulation: SongModulation = { seed: 1, sources: [{
      id: 'a', kind: 'lfo', enabled: true, shape: 'square', sync: true, division: '8 bars', rateHz: 1, phase: 0, reset: 'free', resetTrack: 'partA',
      destinations: [{ target: 'synthA', parameter: 'filterCutoff', depth: 0.05 }],
    }] };
    modulationStore.set(modulation);
    const { lead, options } = play([0, 1, 2, 4], (o) => {
      o.automationSchedulerRef = ref(new AutomationScheduler({ currentTime: 0 } as AudioContext));
    });
    const params = lead.map((c) => c.find((a: unknown): a is { knobsAt?: number; filterCutoff: number } => typeof a === 'object' && a !== null && 'knobsAt' in a));
    expect(params.map((p) => Number(p?.filterCutoff.toFixed(6)))).toEqual([0.95, 0.25, 0.25, 0.15]);
    // The knobs land with the note, not ahead of it, while one is moved.
    expect(params.map((p) => p?.knobsAt)).toEqual([1, 1.125, 1.25, 1.5]);
    expect(options.synthARef.current).toMatchObject({ filterCutoff: 1600 });
    modulationStore.set(null);
  });

  it('drums and sampler banks play theirs', () => {
    const { engine } = play([0, 1, 2]);
    const volumes = (calls: unknown[][], from: (call: unknown[]) => boolean) =>
      calls.filter(from).map((call) => call.find((a): a is { volume: number } => typeof a === 'object' && a !== null && 'volume' in a)?.volume);
    expect(volumes(engine.playDrum.mock.calls, (c) => c[0] === 'kick')).toEqual([1, 0.25, 1]);
    expect(volumes(engine.playSampler.mock.calls, () => true)).toEqual([1, 1, 0.5]);
  });
});
