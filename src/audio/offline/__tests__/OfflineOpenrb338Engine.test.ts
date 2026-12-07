/**
 * Offline openrb-338 (#1730): the model-aware offline 303 render (freeze /
 * export jobs through `render303Offline*`) plays openrb voices through the
 * same openrb338.wasm the live worklet does, and Stock Open303 — what the
 * live part falls back to — when the module is not available.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loadVoiceModule = vi.hoisted(() => vi.fn());
vi.mock('../../../engines/Openrb338ModuleLink', () => ({ loadOpenrb338VoiceModule: loadVoiceModule }));

import { render303OfflineMultiWithMeta, render303OfflineWithMeta, type Offline303PatternData } from '../../OfflineRenderer';
import { openrb338PatternScript, resetOfflineOpenrb338 } from '../OfflineOpenrb338Engine';
import { instantiateOpenrb338, renderOpenrb338 } from '../compare303/openrb338Voice';
import { PARAM } from '../compare303/script';

const OPENRB_WASM = resolve(__dirname, '../../../../openrb338/pkg/openrb338.wasm');

const PATTERN: Offline303PatternData = {
  tempo: 130,
  params: { cutoff: 0.4, resonance: 0.7, envMod: 0.5, decay: 0.45, accent: 0.8, volume: 0.9, slideTime: 0.3 },
  steps: [
    { note: 36 },
    { note: 48, accent: true },
    { note: 43, slide: true },
    { note: 39, velocity: 110 },
  ],
  paramSteps: [null, { cutoff: 0.6 }],
};

beforeEach(() => {
  resetOfflineOpenrb338();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('openrb338PatternScript', () => {
  it('has renderOffline303Pattern\'s step semantics', () => {
    const script = openrb338PatternScript(PATTERN, 44100);
    const step = Math.round((60 / 130 / 4) * 44100);
    expect(script.totalFrames).toBe(step * 4);
    const notes = script.events.filter((e) => e.kind !== 'param');
    expect(notes).toEqual([
      { frame: 0, kind: 'on', note: 36, velocity: 90 },
      { frame: step, kind: 'off', note: 36 },
      { frame: step, kind: 'on', note: 48, velocity: 120 },
      // a slide: no gate close, the note-on while held glides
      { frame: 2 * step, kind: 'on', note: 43, velocity: 90 },
      { frame: 3 * step, kind: 'off', note: 43 },
      { frame: 3 * step, kind: 'on', note: 39, velocity: 110 },
    ]);
    const params = script.events.filter((e) => e.kind === 'param');
    // slideTime has no ReBirth control and is not sent.
    expect(params.filter((e) => e.frame === 0).map((e) => e.kind === 'param' && e.id)).toEqual(
      [PARAM.cutoff, PARAM.resonance, PARAM.envMod, PARAM.decay, PARAM.accent, PARAM.volume],
    );
    expect(params.filter((e) => e.frame === step)).toEqual([{ frame: step, kind: 'param', id: PARAM.cutoff, value: 0.6 }]);
  });
});

describe('render303OfflineWithMeta for openrb voices', () => {
  it('renders Stock Open303 and says so when the module is not available', async () => {
    loadVoiceModule.mockResolvedValue({ module: null, reason: 'not bundled' });
    const openrb = await render303OfflineWithMeta('openrb338-2.0', PATTERN, { sync: true });
    const stock = await render303OfflineWithMeta('stock-open303', PATTERN, { sync: true });
    expect(Array.from(openrb.buffer)).toEqual(Array.from(stock.buffer));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('offline render: not bundled'));
  });

  describe.skipIf(!existsSync(OPENRB_WASM))('with openrb338.wasm', () => {
    beforeEach(() => {
      const module = new WebAssembly.Module(readFileSync(OPENRB_WASM));
      loadVoiceModule.mockResolvedValue({ module });
    });

    it.each([['openrb338-vintage', 'vintage'], ['openrb338-2.0', 'v2']] as const)('%s renders through the module', async (model, mode) => {
      const meta = await render303OfflineWithMeta(model, PATTERN, { sync: true, sampleRate: 44100 });
      const reference = renderOpenrb338(await instantiateOpenrb338(readFileSync(OPENRB_WASM)), mode, openrb338PatternScript(PATTERN, 44100));
      expect(meta.buffer).toEqual(reference);
      expect(Math.max(...meta.buffer.map(Math.abs))).toBeGreaterThan(0.05);
      expect(loadVoiceModule).toHaveBeenCalledTimes(1);
    });

    it('mixes an openrb voice with a stock one', async () => {
      const both = await render303OfflineMultiWithMeta(
        [{ modelId: 'openrb338-2.0', pattern: PATTERN }, { modelId: 'stock-open303', pattern: PATTERN, gain: 0.5 }],
        { sync: true, sampleRate: 44100 },
      );
      const openrb = await render303OfflineWithMeta('openrb338-2.0', PATTERN, { sync: true, sampleRate: 44100 });
      const stock = await render303OfflineWithMeta('stock-open303', PATTERN, { sync: true, sampleRate: 44100 });
      expect(both.buffer[1000]).toBeCloseTo(openrb.buffer[1000] + 0.5 * stock.buffer[1000], 6);
    });
  });
});
