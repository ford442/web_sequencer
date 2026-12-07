/**
 * The pattern model the stem export extends (rest / gate / exact step timing):
 * only an engine with its own amplitude gate may be handed a rest or a gate —
 * the others refuse it rather than sustain a note — and the grid timing the
 * freeze path has always used is unchanged unless a pattern asks for exact.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const gpuRender = vi.hoisted(() => vi.fn());
vi.mock('../../../engines/WebGpu303Engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../engines/WebGpu303Engine')>();
  return { ...actual, renderGpuHighFid303: gpuRender };
});
import {
  assertGridPattern,
  patternUsesRestOrGate,
  renderOffline303Pattern,
  stepStartFrame,
  type Offline303PatternData,
} from '../OfflineOpen303Engine';
import { renderOfflineHighFid303Pattern } from '../OfflineHighFid303Engine';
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

describe('assertGridPattern', () => {
  it('accepts a plain grid and rejects a rest or a gate, naming the engine', () => {
    expect(patternUsesRestOrGate(BASE)).toBe(false);
    expect(patternUsesRestOrGate(WITH_REST)).toBe(true);
    expect(patternUsesRestOrGate(WITH_GATE)).toBe(true);
    expect(() => assertGridPattern(BASE, 'test engine')).not.toThrow();
    expect(() => assertGridPattern(WITH_REST, 'test engine')).toThrow(/test engine cannot render rest or gate steps.*no amplitude gate/);
    expect(() => assertGridPattern(WITH_GATE, 'test engine')).toThrow(/rest or gate/);
  });
});

describe('the engines without an amplitude gate refuse rests and gates', () => {
  it('Open303 family, highfid-cpu and every model id through render303Offline', async () => {
    expect(() => renderOffline303Pattern('stock-open303', WITH_REST, { sampleRate: SR })).toThrow(/rest or gate/);
    expect(() => renderOfflineHighFid303Pattern(WITH_GATE, { sampleRate: SR })).toThrow(/rest or gate/);
    for (const model of ['stock-open303', 'jc303', 'rebirth-2.0', 'highfid-cpu', 'live-highfid', 'gpu-highfid'] as const) {
      await expect(render303OfflineWithMeta(model, WITH_REST, { sync: true, sampleRate: SR })).rejects.toThrow(/rest or gate/);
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
