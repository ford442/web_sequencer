/**
 * Live vs offline parity for synth automation lanes on the rendered voices.
 *
 * Live, a synthA / synthB / bass2 filter lane reaches a note through the step
 * handler's per-note override (`resolveParamAtStep` → `playSynth`'s
 * `resolveEffectiveParams`, which turns the 0–1 lane into Hz / Q). Offline,
 * stems and the AI preview read `resolveSynthLaneAutomation`. A pattern with a
 * filter sweep or a resonance climb must reach the renderer at the same Hz / Q
 * on every step, for every voice family and every interpolation mode, with
 * null ("no change") steps resolved the same way in both.
 *
 * The last block documents which routed lanes the offline renderers still
 * cannot play, so a gap is visible here rather than silent in a bounce.
 */
import { describe, expect, it } from 'vitest';
import { resolveParamAtStep } from '../audio/automation/laneResolver';
import { resolveSynthLaneAutomation } from '../audio/offline/offlineLaneAutomation';
import { resolveEffectiveParams } from '../hooks/audioEngine/audioPlayback/playSynth';
import type { SynthParams, UnifiedAutomationLane, Waveform } from '../types';

const STEPS = 32;

type Interp = 'step' | 'linear' | 'smooth';

/** An AI-song style lane: authored 0–127 per step, null = no change, stored as value / 127. */
function lane(
  target: 'synthA' | 'synthB' | 'bass2',
  parameter: string,
  steps: Array<number | null>,
  interpolation: Interp,
): UnifiedAutomationLane {
  return {
    id: `${target}.${parameter}`,
    target,
    parameter,
    name: parameter,
    points: steps.flatMap((v, step) => (v === null ? [] : [{ step, value: Math.min(1, v / 127) }])),
    interpolation,
    source: 'ai',
    scope: 'song',
    enabled: true,
  };
}

/** Filter sweep: closed → open → closed, with a gap of nulls in the middle. */
const SWEEP: Array<number | null> = Array.from({ length: STEPS }, (_, i) =>
  i >= 12 && i < 16 ? null : Math.round(127 * Math.sin((Math.PI * i) / (STEPS - 1))),
);
/** Resonance climb: starts on step 4 (steps 0–3 play the knob), rises to 127. */
const CLIMB: Array<number | null> = Array.from({ length: STEPS }, (_, i) =>
  i < 4 ? null : Math.round((127 * (i - 4)) / (STEPS - 5)),
);

const KNOB: SynthParams = {
  waveform: 'sawtooth',
  pitch: 0,
  filterCutoff: 1234,
  filterResonance: 3,
  filterMode: 0,
  attack: 0.01,
  decay: 0.2,
  sustain: 0,
  release: 0.1,
  length: 0.25,
  volume: 0.8,
  delayTime: 0,
  delayFeedback: 0,
  delayMix: 0,
  drive: 0,
} as SynthParams;

/** What live playback hands the voice on `step`: the per-note override, scaled by `playSynth`. */
function liveAt(lanes: UnifiedAutomationLane[], target: string, step: number, waveform: Waveform) {
  const forParam = (p: string) => lanes.filter((l) => l.target === target && l.parameter === p);
  const cutoff = resolveParamAtStep(forParam('filterCutoff'), step, 0);
  const resonance = resolveParamAtStep(forParam('filterResonance'), step, 0);
  const eff = resolveEffectiveParams(
    { ...KNOB, waveform },
    {
      ...(cutoff !== null ? { filterCutoff: cutoff } : {}),
      ...(resonance !== null ? { filterResonance: resonance } : {}),
    },
  );
  return { filterCutoff: eff.filterCutoff, filterResonance: eff.filterResonance };
}

/** What the offline renderer plays on `step` (`patternRenderer.automatedHit`: null keeps the knob). */
function offlineAt(
  byTarget: ReturnType<typeof resolveSynthLaneAutomation>['byTarget'],
  target: 'synthA' | 'synthB' | 'bass2',
  step: number,
) {
  const a = byTarget[target];
  return {
    filterCutoff: a?.filterCutoff?.[step] ?? KNOB.filterCutoff,
    filterResonance: a?.filterResonance?.[step] ?? KNOB.filterResonance,
  };
}

const VOICES: Array<{ target: 'synthA' | 'synthB' | 'bass2'; waveform: Waveform }> = [
  { target: 'synthA', waveform: 'sawtooth' },
  { target: 'synthA', waveform: 'rust-saw' },
  { target: 'synthA', waveform: 'cpp-saw' },
  { target: 'synthA', waveform: 'dwgs-saw' },
  { target: 'synthB', waveform: 'cpp-sqr' },
  { target: 'synthA', waveform: '303-saw' },
  { target: 'bass2', waveform: '303-saw' },
];

describe('automation render parity: filter sweep + resonance climb', () => {
  for (const { target, waveform } of VOICES) {
    for (const interpolation of ['step', 'linear', 'smooth'] as const) {
      it(`${target} on ${waveform}, ${interpolation}: offline Hz / Q match live on every step`, () => {
        const lanes = [
          lane(target, 'filterCutoff', SWEEP, interpolation),
          lane(target, 'filterResonance', CLIMB, interpolation),
        ];
        const { byTarget, report } = resolveSynthLaneAutomation(
          lanes,
          { totalSteps: STEPS, stepCount: STEPS, songMode: false },
          [{ target, waveform }],
        );
        expect(report.applied).toEqual([`${target}.filterCutoff`, `${target}.filterResonance`]);
        expect(report.notRendered).toEqual([]);

        const live = Array.from({ length: STEPS }, (_, g) => liveAt(lanes, target, g, waveform));
        const offline = Array.from({ length: STEPS }, (_, g) => offlineAt(byTarget, target, g));
        for (let g = 0; g < STEPS; g++) {
          expect(offline[g].filterCutoff, `step ${g} cutoff`).toBeCloseTo(live[g].filterCutoff, 6);
          expect(offline[g].filterResonance, `step ${g} resonance`).toBeCloseTo(live[g].filterResonance, 6);
        }

        // The movement is there: the sweep opens to the knob's full scale and
        // closes again; the resonance climbs to its full scale.
        const cutoffs = live.map((v) => v.filterCutoff);
        expect(Math.max(...cutoffs)).toBeCloseTo(8000, 0);
        expect(cutoffs[0]).toBe(20);
        expect(live[STEPS - 1].filterResonance).toBeCloseTo(20, 6);
        // Null steps never fall back to the knob once a lane has a point: the
        // lane holds its first value back to step 0 (the climb starts at 0 on
        // step 4), and an interior gap is filled by the lane's interpolation
        // (held on 'step'). Same live and offline (checked above).
        expect(offline[0].filterResonance).toBe(0);
        expect(offline[0].filterResonance).not.toBe(KNOB.filterResonance);
        const hz = (v: number) => Math.max(20, (v / 127) * 8000);
        const [a, b] = [hz(SWEEP[11]!), hz(SWEEP[16]!)];
        for (let g = 12; g < 16; g++) {
          const t = (g - 11) / 5;
          const expected = interpolation === 'step' ? a
            : interpolation === 'linear' ? a + t * (b - a)
              : a + t * t * (3 - 2 * t) * (b - a);
          expect(offline[g].filterCutoff, `gap step ${g}`).toBeCloseTo(expected, 6);
        }
      });
    }
  }

  it('a 127 lane lands where the CUTOFF knob does at full turn (8000 Hz), not past it', () => {
    for (const waveform of ['sawtooth', 'rust-saw', 'cpp-saw', 'dwgs-saw']) {
      const { byTarget } = resolveSynthLaneAutomation(
        [lane('synthA', 'filterCutoff', Array<number>(16).fill(127), 'step')],
        { totalSteps: 16, stepCount: 16, songMode: false },
        [{ target: 'synthA', waveform }],
      );
      expect(byTarget.synthA?.filterCutoff?.every((hz) => hz === 8000), waveform).toBe(true);
    }
  });
});

describe('automation render parity: what the stem / preview render still cannot play', () => {
  const ROUTED = ['filterCutoff', 'filterResonance', 'decay', 'envMod', 'accent', 'volume', 'drive'];
  const report = (target: 'synthA' | 'bass2', waveform: string) =>
    resolveSynthLaneAutomation(
      ROUTED.map((p) => lane(target, p, Array<number>(16).fill(64), 'step')),
      { totalSteps: 16, stepCount: 16, songMode: false },
      [{ target, waveform }],
    ).report;

  it('synthA on an oscillator voice: filter plays; decay (303-only live too) and the rest are reported', () => {
    for (const waveform of ['rust-saw', 'cpp-saw', 'dwgs-saw', 'sawtooth']) {
      const r = report('synthA', waveform);
      expect(r.applied, waveform).toEqual(['synthA.filterCutoff', 'synthA.filterResonance']);
      expect(r.notRendered.map((s) => s.lane), waveform).toEqual([
        'synthA.accent', 'synthA.decay', 'synthA.drive', 'synthA.envMod', 'synthA.volume',
      ]);
    }
  });

  it('bass2: filter and decay play; envMod / accent / volume / drive are reported', () => {
    const r = report('bass2', '303-saw');
    expect(r.applied).toEqual(['bass2.decay', 'bass2.filterCutoff', 'bass2.filterResonance']);
    expect(r.notRendered.map((s) => s.lane)).toEqual(['bass2.accent', 'bass2.drive', 'bass2.envMod', 'bass2.volume']);
    for (const skip of r.notRendered) expect(skip.reason).toMatch(/stem renderer has no/);
  });
});
