/**
 * Offline openrb-338 render (#1730): the openrb voices freeze / export through
 * the same `openrb338.wasm` the live worklet plays, so a render at 44.1 kHz
 * is the live voice's output for the same notes, bit for bit.
 *
 * The module is bundled by default (GPL-3.0-only; absent from a
 * `HYPHON_OPENRB338=0` stub build). Without it — or when it fails to load — callers
 * render Stock Open303, which is what the live part plays in that case too.
 *
 * The step pattern becomes an event script with the semantics of
 * `renderOffline303Pattern`: each step starts with its param changes, a
 * non-slide step closes the previous gate first, then the note starts (a
 * note-on while one is held is a slide). The script is played through the
 * reference driver (compare303/openrb338Voice.ts).
 */

import {
  openrb338ModeForModel,
  supportsOpenrb338,
  type Openrb338Exports,
} from '../../audio-worklets/openrb338';
import { OPEN303_PARAM_IDS } from '../../audio-worklets/open303/shared';
import { loadOpenrb338VoiceModule } from '../../engines/Openrb338ModuleLink';
import { renderOpenrb338 } from './compare303/openrb338Voice';
import type { Voice303Event, Voice303Script } from './compare303/script';
import { stepStartFrame, type Offline303Params, type Offline303PatternData } from './OfflineOpen303Engine';

/** Offline303Params keys the ReBirth model has a control for → shared 303 param ids. */
const PARAM_IDS: Partial<Record<keyof Offline303Params, number>> = {
  waveform: OPEN303_PARAM_IDS.setWaveform,
  cutoff: OPEN303_PARAM_IDS.setCutoff,
  resonance: OPEN303_PARAM_IDS.setResonance,
  envMod: OPEN303_PARAM_IDS.setEnvMod,
  decay: OPEN303_PARAM_IDS.setDecay,
  accent: OPEN303_PARAM_IDS.setAccent,
  volume: OPEN303_PARAM_IDS.setVolume,
};

export type OfflineOpenrb338 = { exports: Openrb338Exports } | { reason: string };

let loading: Promise<OfflineOpenrb338> | null = null;

/** The module's exports for offline renders (main thread), or why there are none. Loaded once. */
export function loadOfflineOpenrb338(): Promise<OfflineOpenrb338> {
  loading ??= (async (): Promise<OfflineOpenrb338> => {
    const data = await loadOpenrb338VoiceModule();
    if (!data.module) return { reason: data.reason ?? 'openrb338.wasm unavailable' };
    try {
      const instance = await WebAssembly.instantiate(data.module, {});
      return supportsOpenrb338(instance.exports)
        ? { exports: instance.exports }
        : { reason: 'openrb338.wasm ABI mismatch' };
    } catch (e) {
      return { reason: `openrb338.wasm failed to instantiate (${e instanceof Error ? e.message : String(e)})` };
    }
  })();
  return loading;
}

/** Test hook. */
export function resetOfflineOpenrb338(): void {
  loading = null;
}

function paramEvents(frame: number, params: Partial<Offline303Params> | null | undefined, out: Voice303Event[]): void {
  if (!params) return;
  for (const [key, id] of Object.entries(PARAM_IDS) as [keyof Offline303Params, number][]) {
    const value = params[key];
    if (typeof value === 'number' && Number.isFinite(value)) out.push({ frame, kind: 'param', id, value });
  }
}

/**
 * The step pattern as an event script at `sampleRate`.
 *
 * A grid of plain notes is `renderOffline303Pattern`'s script (a non-slide step
 * closes the held note, a slide's note-on lands while it is held). Beyond that
 * the module has the gate the soft engines lack, so a `rest` step is silence
 * and a note's `gate` closes it that many steps after it starts — the live
 * rules of `playSynth` + the worklet:
 *
 * - a note slid into has no gate close, and runs until the next note-on;
 * - a slide drops the previous note's pending gate close, so the note-on lands
 *   while it is held and glides — but only when that close has not fired yet
 *   (a gate shorter than the step, or a rest, closed it: plain note-on);
 * - a slide needs a note played before it (live: `lastFreq > 0`);
 * - a plain note-on closes whatever is still held.
 */
export function openrb338PatternScript(pattern: Offline303PatternData, sampleRate: number): Voice303Script {
  const tempo = pattern.tempo ?? 120;
  const stepDur = pattern.stepDurationSec ?? (60 / tempo) / 4;
  const startOf = (step: number) => stepStartFrame(step, stepDur, sampleRate, pattern.exactStepTiming);
  const totalFrames = startOf(pattern.steps.length);
  const events: Voice303Event[] = [];
  paramEvents(0, pattern.params, events);
  let held = -1;
  let pendingOff: { frame: number; note: number } | null = null;
  let playedAny = false;
  for (let i = 0; i < pattern.steps.length; i++) {
    const step = pattern.steps[i];
    const frame = startOf(i);
    paramEvents(frame, pattern.paramSteps?.[i], events);
    if (step.rest) continue;
    const slide = step.slide === true && playedAny;
    if (pendingOff) {
      if (slide && pendingOff.frame >= frame) {
        pendingOff = null;
      } else if (pendingOff.frame <= frame) {
        events.push({ frame: pendingOff.frame, kind: 'off', note: pendingOff.note });
        held = -1;
        pendingOff = null;
      }
    }
    if (held >= 0 && !slide) {
      events.push({ frame, kind: 'off', note: held });
      held = -1;
      pendingOff = null;
    }
    events.push({ frame, kind: 'on', note: step.note, velocity: step.velocity ?? (step.accent ? 120 : 90) });
    held = step.note;
    playedAny = true;
    pendingOff = slide ? null : { frame: startOf(i + (step.gate ?? 1)), note: step.note };
  }
  // A gate close inside the render (the one at its very end is never heard).
  if (pendingOff && pendingOff.frame < totalFrames) events.push({ frame: pendingOff.frame, kind: 'off', note: pendingOff.note });
  return { sampleRate, totalFrames, events };
}

/** Render an openrb voice's step pattern (mono, at `sampleRate`, default 44.1 kHz). */
export function renderOfflineOpenrb338Pattern(
  exports: Openrb338Exports,
  modelId: string,
  pattern: Offline303PatternData,
  options: { sampleRate?: number } = {},
): Float32Array {
  const mode = openrb338ModeForModel(modelId);
  if (!mode) throw new Error(`${modelId} is not an openrb-338 voice`);
  return renderOpenrb338(exports, mode, openrb338PatternScript(pattern, options.sampleRate ?? 44100));
}
