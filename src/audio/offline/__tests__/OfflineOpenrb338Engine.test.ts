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
import { instantiateOpenrb338, renderOpenrb338, renderOpenrb338Live } from '../compare303/openrb338Voice';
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

describe('openrb338PatternScript: rests, gates and exact step timing (stem export)', () => {
  const SR = 44100;
  /** 120 BPM: a step is 5512.5 frames, so the grid's rounding shows. */
  const pattern = (steps: Offline303PatternData['steps'], extra: Partial<Offline303PatternData> = {}): Offline303PatternData => ({
    tempo: 120, stepDurationSec: 0.125, params: { cutoff: 0.4 }, steps, ...extra,
  });
  const noteEvents = (p: Offline303PatternData) => openrb338PatternScript(p, SR).events.filter((e) => e.kind !== 'param');
  const REST = { note: 0, rest: true } as const;

  it('a rest plays nothing, and the note before it is released where its gate ends', () => {
    expect(noteEvents(pattern([{ note: 36 }, REST, { note: 38 }, { note: 40 }], { exactStepTiming: true }))).toEqual([
      { frame: 0, kind: 'on', note: 36, velocity: 90 },
      { frame: 5513, kind: 'off', note: 36 },
      { frame: 11025, kind: 'on', note: 38, velocity: 90 },
      { frame: 16538, kind: 'off', note: 38 },
      { frame: 16538, kind: 'on', note: 40, velocity: 90 },
    ]);
  });

  it('a gate holds the note for that many steps, and a gate shorter than a step releases inside it', () => {
    const events = noteEvents(pattern([{ note: 36, gate: 2 }, REST, { note: 40, gate: 0.5 }, REST, REST], { exactStepTiming: true }));
    expect(events).toEqual([
      { frame: 0, kind: 'on', note: 36, velocity: 90 },
      { frame: 11025, kind: 'off', note: 36 },
      { frame: 11025, kind: 'on', note: 40, velocity: 90 },
      { frame: 13781, kind: 'off', note: 40 }, // round(2.5 * 5512.5)
    ]);
  });

  it('a slide glides into the held note and carries no gate close of its own; the next plain note closes it', () => {
    expect(noteEvents(pattern([{ note: 36 }, { note: 38, slide: true }, { note: 40, slide: true, gate: 4 }, { note: 43 }], { exactStepTiming: true }))).toEqual([
      { frame: 0, kind: 'on', note: 36, velocity: 90 },
      { frame: 5513, kind: 'on', note: 38, velocity: 90 },
      { frame: 11025, kind: 'on', note: 40, velocity: 90 },
      { frame: 16538, kind: 'off', note: 40 },
      { frame: 16538, kind: 'on', note: 43, velocity: 90 },
    ]);
  });

  it('a slide needs a note before it, and not one that has already been released', () => {
    expect(noteEvents(pattern([{ note: 36, slide: true }, { note: 38 }]))).toEqual([
      { frame: 0, kind: 'on', note: 36, velocity: 90 },
      { frame: 5513, kind: 'off', note: 36 },
      { frame: 5513, kind: 'on', note: 38, velocity: 90 },
    ]);
    // The note is off by step 2, so the "slide" is a plain note-on.
    expect(noteEvents(pattern([{ note: 36 }, REST, { note: 38, slide: true }]))).toEqual([
      { frame: 0, kind: 'on', note: 36, velocity: 90 },
      { frame: 5513, kind: 'off', note: 36 },
      { frame: 11026, kind: 'on', note: 38, velocity: 90 },
    ]);
  });

  it('exactStepTiming places step i at round(i * step * rate) instead of i * round(step * rate)', () => {
    const steps: Offline303PatternData['steps'] = [{ note: 36 }, { note: 38 }, { note: 40 }, { note: 43 }];
    const exact = openrb338PatternScript(pattern(steps, { exactStepTiming: true }), SR);
    const grid = openrb338PatternScript(pattern(steps), SR);
    expect(exact.totalFrames).toBe(22050);
    expect(grid.totalFrames).toBe(4 * 5513);
    expect(exact.events.filter((e) => e.kind === 'on').map((e) => e.frame)).toEqual([0, 5513, 11025, 16538]);
    expect(grid.events.filter((e) => e.kind === 'on').map((e) => e.frame)).toEqual([0, 5513, 11026, 16539]);
  });

  it('a ReBirth rest sends the module\'s rest and its note-off half a step later (default) or `gate` steps later', () => {
    const rb = (note: number, extra: Partial<Offline303PatternData['steps'][number]> = {}) => ({ note, rest: true, rebirthRest: true, ...extra });
    expect(noteEvents(pattern([{ note: 36 }, rb(41, { velocity: 102 }), rb(43, { accent: true, gate: 1 }), REST], { exactStepTiming: true }))).toEqual([
      { frame: 0, kind: 'on', note: 36, velocity: 90 },
      // the note's gate closes before the rest on the same frame, so the rest is not a slide
      { frame: 5513, kind: 'off', note: 36 },
      { frame: 5513, kind: 'rest', note: 41, velocity: 102 },
      { frame: 8269, kind: 'restoff', note: 41 }, // round(1.5 * 5512.5)
      { frame: 11025, kind: 'rest', note: 43, velocity: 120 },
      { frame: 16538, kind: 'restoff', note: 43 },
    ]);
  });

  it('a rest under a held note comes after the note-on, and a rest\'s note-off comes before a note-on on its frame', () => {
    const rb = (note: number, gate = 0.5) => ({ note, rest: true, rebirthRest: true, gate });
    expect(noteEvents(pattern([{ note: 36, gate: 2 }, rb(41, 1), { note: 38 }, rb(40, 2)], { exactStepTiming: true }))).toEqual([
      { frame: 0, kind: 'on', note: 36, velocity: 90 },
      { frame: 5513, kind: 'rest', note: 41, velocity: 90 }, // under the held 36: the module slides its pitch
      { frame: 11025, kind: 'off', note: 36 },
      { frame: 11025, kind: 'restoff', note: 41 },
      { frame: 11025, kind: 'on', note: 38, velocity: 90 },
      { frame: 16538, kind: 'off', note: 38 },
      { frame: 16538, kind: 'rest', note: 40, velocity: 90 },
      // its note-off would land on the end (step 5): never scheduled
    ]);
  });

  it('a rest\'s note-off still follows an earlier note\'s gate close when a later step changes a knob on that frame', () => {
    const rb = { note: 41, rest: true, rebirthRest: true, gate: 1 } as const;
    const events = openrb338PatternScript(
      pattern([{ note: 36, gate: 2 }, rb, { note: 38 }], { exactStepTiming: true, paramSteps: [null, null, { cutoff: 0.9 }] }),
      SR,
    ).events.filter((e) => e.frame === 11025);
    // Live queue order: step 0's gate close, step 1's rest note-off, then step 2's knob and note-on.
    expect(events.map((e) => e.kind)).toEqual(['param', 'off', 'restoff', 'on']);
  });

  it('a rest\'s note-off that rounds to the rest\'s own frame comes after the rest', () => {
    const events = noteEvents(pattern([{ note: 0, rest: true, rebirthRest: true, gate: 1e-6 }, REST], { exactStepTiming: true }));
    expect(events).toEqual([
      { frame: 0, kind: 'rest', note: 0, velocity: 90 },
      { frame: 0, kind: 'restoff', note: 0 },
    ]);
  });

  it('keeps a rest step\'s parameter changes, and never schedules the close that falls on the end', () => {
    const script = openrb338PatternScript(pattern([{ note: 36 }, REST, { note: 38 }], { exactStepTiming: true, paramSteps: [null, { cutoff: 0.9 }] }), SR);
    expect(script.events.filter((e) => e.kind === 'param' && e.frame === 5513)).toEqual([{ frame: 5513, kind: 'param', id: PARAM.cutoff, value: 0.9 }]);
    expect(script.events.filter((e) => e.kind === 'off').map((e) => e.frame)).toEqual([5513]);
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

    it('renders ReBirth rests as the live voice plays them, bit for bit', async () => {
      const exports = await instantiateOpenrb338(readFileSync(OPENRB_WASM));
      const rb = (note: number, extra: Partial<Offline303PatternData['steps'][number]> = {}) => ({ note, rest: true, rebirthRest: true, ...extra });
      const steps: Offline303PatternData['steps'] = [
        { note: 36, gate: 2 }, rb(43, { gate: 1 }), { note: 39, accent: true }, rb(41, { accent: true }),
        { note: 0, rest: true }, rb(34, { gate: 1 }), { note: 46 }, rb(36),
      ];
      const withRests = openrb338PatternScript({ ...PATTERN, steps, exactStepTiming: true }, 44100);
      const without = openrb338PatternScript({ ...PATTERN, steps: steps.map((st) => (st.rebirthRest ? { note: 0, rest: true } : st)), exactStepTiming: true }, 44100);
      for (const mode of ['vintage', 'v2'] as const) {
        const reference = renderOpenrb338(exports, mode, withRests);
        expect(renderOpenrb338Live(exports, mode, withRests).subarray(0, reference.length)).toEqual(reference);
        expect(reference).not.toEqual(renderOpenrb338(exports, mode, without));
      }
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
