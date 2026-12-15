/**
 * The pattern model the stem export extends (rest / gate / slide / exact step
 * timing). The grid engines play a pattern the way their live voices do behind
 * the native MonoNoteEngine (#1773): every note-on releases the held note first,
 * so nothing glides; a rest sends nothing, so the previous note decays on; a
 * note-off only closes a gate no later note-on reads. And the grid timing the
 * freeze path has always used is unchanged unless a pattern asks for exact.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const gpuRender = vi.hoisted(() => vi.fn());
vi.mock('../../../engines/WebGpu303Engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../engines/WebGpu303Engine')>();
  return { ...actual, renderGpuHighFid303: gpuRender };
});
import {
  OfflineOpen303Engine,
  patternUsesRestOrGate,
  renderOffline303Pattern,
  stepStartFrame,
  type Offline303PatternData,
} from '../OfflineOpen303Engine';
import { OfflineHighFid303Engine, renderOfflineHighFid303Pattern } from '../OfflineHighFid303Engine';
import { render303OfflineWithMeta } from '../../OfflineRenderer';

const SR = 44100;
const BASE: Offline303PatternData = {
  tempo: 120,
  stepDurationSec: 0.125,
  params: { cutoff: 0.4, resonance: 0.5, decay: 0.4, accent: 0.5, envMod: 0.3, volume: 0.9 },
  steps: [{ note: 36 }, { note: 38 }, { note: 40 }, { note: 43 }],
};
const WITH_REST: Offline303PatternData = { ...BASE, steps: [{ note: 36 }, { note: 0, rest: true }, { note: 40 }, { note: 43 }] };
const WITH_GATE: Offline303PatternData = { ...BASE, steps: [{ note: 36, gate: 2 }, { note: 38 }, { note: 40 }, { note: 43 }] };

describe('stepStartFrame', () => {
  it('is the grid i * round(step * rate) by default and round(i * step * rate) when exact', () => {
    expect(stepStartFrame(3, 0.125, SR, undefined)).toBe(3 * 5513);
    expect(stepStartFrame(3, 0.125, SR, false)).toBe(3 * 5513);
    expect(stepStartFrame(3, 0.125, SR, true)).toBe(16538);
    expect(stepStartFrame(0, 0.125, SR, true)).toBe(0);
    expect(stepStartFrame(4, 0.125, SR, true)).toBe(22050);
  });

  it('places a fractional step proportionally on the grid', () => {
    expect(stepStartFrame(1.5, 0.125, SR, undefined)).toBe(Math.round(1.5 * 5513));
  });

  it('never has a zero-frame step', () => {
    expect(stepStartFrame(2, 1e-9, SR, undefined)).toBe(2);
  });

  it('drifts on the grid and not when exact: 512 steps at 120 BPM / 44.1 kHz', () => {
    expect(stepStartFrame(512, 0.125, SR, undefined) - stepStartFrame(512, 0.125, SR, true)).toBe(256);
  });
});

describe('patternUsesRestOrGate', () => {
  it('flags a rest or a gate step', () => {
    expect(patternUsesRestOrGate(BASE)).toBe(false);
    expect(patternUsesRestOrGate(WITH_REST)).toBe(true);
    expect(patternUsesRestOrGate(WITH_GATE)).toBe(true);
  });
});

const STEP = 5513; // round(0.125 * 44100), the freeze grid

/** What the live voice gets for `notes` (null = rest): a released note before every note-on, nothing on a rest. */
function liveReference(engine: OfflineOpen303Engine | OfflineHighFid303Engine, notes: Array<number | null>): Float32Array {
  const out = new Float32Array(notes.length * STEP);
  const block = new Float32Array(128);
  let held = -1;
  let write = 0;
  for (const note of notes) {
    if (note !== null) {
      if (held >= 0) engine.noteOff(held);
      engine.noteOn(note, 90);
      held = note;
    }
    for (let left = STEP; left > 0; ) {
      const n = Math.min(128, left);
      engine.process(block, n);
      out.set(block.subarray(0, n), write);
      write += n;
      left -= n;
    }
  }
  return out;
}

const ENGINES = [
  {
    id: 'stock-open303',
    render: (p: Offline303PatternData) => renderOffline303Pattern('stock-open303', p, { sampleRate: SR }),
    fresh: () => new OfflineOpen303Engine(SR, 'stock-open303', BASE.params),
  },
  {
    id: 'highfid-cpu',
    render: (p: Offline303PatternData) => renderOfflineHighFid303Pattern(p, { sampleRate: SR }),
    fresh: () => new OfflineHighFid303Engine(SR, BASE.params),
  },
] as const;

describe('the grid engines play steps as their live voices do', () => {
  for (const { id, render, fresh } of ENGINES) {
    it(`${id}: a rest sends nothing, so the note before it decays on through it`, () => {
      const out = render(WITH_REST);
      expect(Array.from(out)).toEqual(Array.from(liveReference(fresh(), [36, null, 40, 43])));
      // Not silence, and not a new note: the step differs from a played one.
      const restStep = out.subarray(STEP, 2 * STEP);
      expect(restStep.some((x) => x !== 0)).toBe(true);
      expect(Array.from(restStep)).not.toEqual(Array.from(render(BASE).subarray(STEP, 2 * STEP)));
    });

    it(`${id}: a note's gate is inaudible (its note-off only closes a gate no later note-on reads)`, () => {
      expect(Array.from(render(WITH_GATE))).toEqual(Array.from(render(BASE)));
    });

    it(`${id}: a slide step retriggers — the live MonoNoteEngine releases the held note first`, () => {
      const slid: Offline303PatternData = { ...BASE, steps: BASE.steps.map((s, i) => (i % 2 ? { ...s, slide: true } : s)) };
      expect(Array.from(render(slid))).toEqual(Array.from(render(BASE)));
      expect(Array.from(render(BASE))).toEqual(Array.from(liveReference(fresh(), [36, 38, 40, 43])));
    });

    it(`${id}: a ReBirth rest step is a plain rest (live, rest records reach the openrb voice only)`, () => {
      const rebirth: Offline303PatternData = {
        ...BASE,
        steps: [{ note: 36 }, { note: 41, velocity: 127, rest: true, rebirthRest: true, gate: 0.5 }, { note: 40 }, { note: 43 }],
      };
      expect(Array.from(render(rebirth))).toEqual(Array.from(render(WITH_REST)));
    });
  }

  it('every model id renders rests through render303Offline, and gpu-highfid takes them to the CPU engine', async () => {
    vi.stubGlobal('Worker', undefined);
    try {
      for (const model of ['stock-open303', 'jc303', 'rebirth-2.0', 'highfid-cpu', 'live-highfid', 'gpu-highfid'] as const) {
        const meta = await render303OfflineWithMeta(model, WITH_REST, { sampleRate: SR });
        expect(meta.buffer.length).toBe(4 * STEP);
      }
      expect(gpuRender).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('exactStepTiming', () => {
  afterEach(() => {
    gpuRender.mockReset();
    vi.unstubAllGlobals();
  });

  it('leaves a pattern that does not ask for it byte-identical, and lengthens or shortens the render only to the exact grid', () => {
    const grid = renderOffline303Pattern('stock-open303', BASE, { sampleRate: SR });
    const exact = renderOffline303Pattern('stock-open303', { ...BASE, exactStepTiming: true }, { sampleRate: SR });
    expect(grid.length).toBe(4 * 5513);
    expect(exact.length).toBe(22050);
    expect(Array.from(renderOffline303Pattern('stock-open303', { ...BASE, exactStepTiming: false }, { sampleRate: SR }))).toEqual(Array.from(grid));
  });

  it('routes a gpu-highfid voice to the CPU engine when the pattern asks for the exact grid, and keeps the GPU path otherwise', async () => {
    vi.stubGlobal('Worker', undefined); // no worker pool: the CPU render runs in this thread
    gpuRender.mockResolvedValue({ buffer: new Float32Array(4 * 5513), latencyMs: 0, usedGpu: true, oversample: 1 });

    const exact = await render303OfflineWithMeta('gpu-highfid', { ...BASE, exactStepTiming: true }, { sampleRate: SR });
    expect(gpuRender).not.toHaveBeenCalled();
    expect(exact.buffer.length).toBe(22050);

    const grid = await render303OfflineWithMeta('gpu-highfid', BASE, { sampleRate: SR });
    expect(gpuRender).toHaveBeenCalledTimes(1);
    expect(grid.buffer.length).toBe(4 * 5513);
  });
});
