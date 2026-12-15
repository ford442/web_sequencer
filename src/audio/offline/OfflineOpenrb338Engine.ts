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
import { sortEvents, type Voice303Event, type Voice303Script } from './compare303/script';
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

/** A ReBirth rest's note-off comes half a step after it. */
const REST_GATE_STEPS = 0.5;

/** A step's MIDI velocity: its own, else the accent flag as `renderOffline303Pattern` reads it. */
function velocityOf(step: Offline303PatternData['steps'][number]): number {
  return step.velocity ?? (step.accent ? 120 : 90);
}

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
 * - a plain note-on closes whatever is still held;
 * - a `rebirthRest` step is ReBirth's rest (live: `playRest303`): the module's
 *   rest note-on on the step, which opens no gate and leaves a held note held
 *   (the module slides its pitch), and the rest's own note-off `gate` steps
 *   later (default half a step), which the driver passes on only while no
 *   note is held. A slide does not drop it: it is not the gate it glides from.
 *   With `slide` set it is a sliding rest (divergence 3): the module's
 *   `openrb303_rest_slide`, so the next note arrives legato.
 */
export function openrb338PatternScript(pattern: Offline303PatternData, sampleRate: number): Voice303Script {
  const tempo = pattern.tempo ?? 120;
  const stepDur = pattern.stepDurationSec ?? (60 / tempo) / 4;
  const startOf = (step: number) => stepStartFrame(step, stepDur, sampleRate, pattern.exactStepTiming);
  const totalFrames = startOf(pattern.steps.length);
  const events: Voice303Event[] = [];
  /** The step that scheduled each gate close (live: the note's own step) and each rest. */
  const scheduledBy = new Map<Voice303Event, number>();
  const rests: Voice303Event[] = [];
  const restOffs: RestOff[] = [];
  paramEvents(0, pattern.params, events);
  let held = -1;
  let pendingOff: { frame: number; note: number; origin: number } | null = null;
  let playedAny = false;
  const closeGate = (off: { frame: number; note: number; origin: number }) => {
    const event: Voice303Event = { frame: off.frame, kind: 'off', note: off.note };
    scheduledBy.set(event, off.origin);
    events.push(event);
  };
  for (let i = 0; i < pattern.steps.length; i++) {
    const step = pattern.steps[i];
    const frame = startOf(i);
    paramEvents(frame, pattern.paramSteps?.[i], events);
    if (step.rest) {
      if (step.rebirthRest) {
        const slide = step.slide === true ? { slide: true } : {};
        const rest: Voice303Event = { frame, kind: 'rest', note: step.note, velocity: velocityOf(step), ...slide };
        scheduledBy.set(rest, i);
        rests.push(rest);
        const off = startOf(i + (step.gate ?? REST_GATE_STEPS));
        // As with a note's gate close, one at the render's very end is never heard.
        if (off < totalFrames) restOffs.push({ event: { frame: off, kind: 'restoff', note: step.note, ...slide }, origin: i });
      }
      continue;
    }
    const slide = step.slide === true && playedAny;
    if (pendingOff) {
      if (slide && pendingOff.frame >= frame) {
        pendingOff = null;
      } else if (pendingOff.frame <= frame) {
        closeGate(pendingOff);
        held = -1;
        pendingOff = null;
      }
    }
    if (held >= 0 && !slide) {
      events.push({ frame, kind: 'off', note: held });
      held = -1;
      pendingOff = null;
    }
    events.push({ frame, kind: 'on', note: step.note, velocity: velocityOf(step) });
    held = step.note;
    playedAny = true;
    pendingOff = slide ? null : { frame: startOf(i + (step.gate ?? 1)), note: step.note, origin: i };
  }
  // A gate close inside the render (the one at its very end is never heard).
  if (pendingOff && pendingOff.frame < totalFrames) closeGate(pendingOff);
  return { sampleRate, totalFrames, events: mergeRestOffs(placeRests(sortEvents(events), rests), restOffs, scheduledBy) };
}

/**
 * Put each rest last on its frame. Live, a rest is queued when its step is
 * scheduled, after every gate close an earlier note scheduled for that frame
 * and after the step's params; nothing later lands on a step's first frame.
 * So a note whose gate closes where the rest starts is released first.
 */
function placeRests(sorted: Voice303Event[], rests: readonly Voice303Event[]): Voice303Event[] {
  if (rests.length === 0) return sorted;
  const out = sorted.slice();
  for (const rest of rests) {
    let at = 0;
    while (at < out.length && out[at].frame <= rest.frame) at++;
    out.splice(at, 0, rest);
  }
  return out;
}

interface RestOff {
  event: Voice303Event & { kind: 'restoff' };
  /** The rest's step. */
  origin: number;
}

/**
 * Place each rest's note-off among the frame-sorted events where the live
 * voice's queue has it. Live, an event is queued when its step is scheduled
 * and a frame's events apply in queue order, so on the rest's off frame it
 * comes after the gate closes of notes from the rest's step or earlier and after
 * the rest itself (a gate that rounds to the rest's own frame), and before the
 * note-ons later steps scheduled there. The order decides whether a note is
 * still held when it arrives.
 *
 * It goes after the last same-frame event scheduled at or before the rest's
 * step, not before the first one scheduled later: a later step's param change
 * on that frame sorts ahead of an earlier note's gate close, and stopping at
 * it would put the note-off in front of that close, where the driver drops it.
 */
function mergeRestOffs(
  sorted: Voice303Event[],
  restOffs: readonly RestOff[],
  scheduledBy: ReadonlyMap<Voice303Event, number>,
): Voice303Event[] {
  if (restOffs.length === 0) return sorted;
  const out = sorted.slice();
  const ordered = restOffs.slice().sort((a, b) => a.event.frame - b.event.frame || a.origin - b.origin);
  for (const { event, origin } of ordered) {
    let at = 0;
    while (at < out.length && out[at].frame < event.frame) at++;
    for (let j = at; j < out.length && out[j].frame === event.frame; j++) {
      const e = out[j];
      if (e.kind === 'restoff' || (scheduledBy.get(e) ?? Infinity) <= origin) at = j + 1;
    }
    out.splice(at, 0, event);
  }
  return out;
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
