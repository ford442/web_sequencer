/**
 * Drives `openrb338.wasm` (GPL-3.0-only, opt-in build) through its C ABI to
 * render an event script, for the voice comparison harness (#1543).
 *
 * Environment-agnostic: it takes the module's bytes (or exports), so the Node
 * CLI and tests read the file and the browser could fetch it. The module is
 * the same one `tools/verify-wasm.mjs` checks bit for bit against upstream
 * openrb-338 at 44.1 kHz, so a render here at 44.1 kHz is ReBirth 2.01's 303.
 */

import {
  OPENRB338_MODE_IDS,
  OPENRB338_REST_ARG,
  OPENRB338_SLIDE_ARG,
  OPENRB338_SLIDING_REST_ARG,
  supportsOpenrb338,
  type Openrb338Exports,
  type Openrb338Mode,
} from '../../../audio-worklets/openrb338';
import { Openrb338LiveVoice } from '../../../audio-worklets/open303/openrb338LiveVoice';
import { EventType } from '../../../shared/rt/eventLayout';
import { playScript, sortEvents, type Voice303Script } from './script';

/** Frames reserved in the voice's render buffer (one `openrb303_render` call at most). */
const MAX_FRAMES = 4096;

/** Instantiate the module (it has no imports) and check it speaks this ABI. */
export async function instantiateOpenrb338(bytes: BufferSource): Promise<Openrb338Exports> {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  if (!supportsOpenrb338(instance.exports)) {
    throw new Error('openrb338.wasm does not satisfy the Openrb338Exports ABI');
  }
  return instance.exports;
}

/**
 * Render `script` through one openrb-338 voice in `mode`.
 *
 * Every event goes straight to the module, as written, with the one rule the
 * live voice adds for rest steps: a `restoff` reaches the module only while no
 * note is held (a note is held from its `on` until its `off` or an `alloff`).
 * A module without the optional `openrb303_rest` export drops `rest` and
 * `restoff`, as the live voice does.
 */
export function renderOpenrb338(
  exports: Openrb338Exports,
  mode: Openrb338Mode,
  script: Voice303Script,
): Float32Array {
  const handle = exports.openrb303_create(script.sampleRate, OPENRB338_MODE_IDS[mode]);
  if (handle === 0) throw new Error(`openrb303_create(${script.sampleRate}, ${mode}) failed`);
  try {
    const ptr = exports.openrb303_buffer(handle, MAX_FRAMES) >>> 0;
    const out = new Float32Array(script.totalFrames);
    const rest = exports.openrb303_rest;
    // A module without the sliding rest plays one as a plain rest, as the live voice does.
    const restSlide = rest && (exports.openrb303_rest_slide ?? rest);
    let written = 0;
    let held = -1;
    playScript(
      script,
      MAX_FRAMES,
      (event) => {
        switch (event.kind) {
          case 'on':
            exports.openrb303_note_on(handle, event.note, event.velocity);
            held = event.note;
            break;
          case 'off':
            exports.openrb303_note_off(handle, event.note);
            if (event.note === held) held = -1;
            break;
          case 'param':
            exports.openrb303_set_param(handle, event.id, event.value);
            break;
          case 'alloff':
            exports.openrb303_all_notes_off(handle);
            held = -1;
            break;
          case 'rest':
            (event.slide ? restSlide : rest)?.(handle, event.note, event.velocity);
            break;
          case 'restoff':
            if (rest && held < 0) exports.openrb303_note_off(handle, event.note);
            break;
        }
      },
      (frames) => {
        exports.openrb303_render(handle, frames);
        // memory.buffer can be replaced if the module grows, so view it per call.
        out.set(new Float32Array(exports.memory.buffer, ptr, frames), written);
        written += frames;
      },
    );
    return out;
  } finally {
    exports.openrb303_destroy(handle);
  }
}

/** The `a0` `Open303Oscillator.rest` tags a rest's NOTE_ON / NOTE_OFF with. */
function restArg(slide: boolean | undefined): number {
  return slide ? OPENRB338_SLIDING_REST_ARG : OPENRB338_REST_ARG;
}

/** The render quantum the worklet path runs in. */
const QUANTUM = 128;

/**
 * Render `script` the way the 303 worklet plays an openrb voice (#1729):
 * `Openrb338LiveVoice` (the worklet's own class) at 128-frame quanta, every
 * event posted before the quantum it falls in, as the sequencer's lookahead
 * does. A note-on that lands while a note is held is sent as a slide
 * (`OPENRB338_SLIDE_ARG`), which is what `playSynth` marks; an `alloff` is an
 * ALL_NOTES_OFF record on its frame; a `rest` / `restoff` is the NOTE_ON /
 * NOTE_OFF pair tagged `OPENRB338_REST_ARG` that `Open303Oscillator.rest` sends
 * (`OPENRB338_SLIDING_REST_ARG` for a sliding rest).
 *
 * For a script in ReBirth's form at 44.1 kHz this equals `renderOpenrb338`
 * bit for bit; the comparison harness checks that on every case.
 */
export function renderOpenrb338Live(
  exports: Openrb338Exports,
  mode: Openrb338Mode,
  script: Voice303Script,
): Float32Array {
  const voice = Openrb338LiveVoice.create(exports, script.sampleRate, mode);
  if (!voice) throw new Error(`Openrb338LiveVoice.create(${script.sampleRate}, ${mode}) failed`);
  try {
    const events = sortEvents(script.events);
    const frames = Math.ceil(script.totalFrames / QUANTUM) * QUANTUM;
    const out = new Float32Array(frames);
    const block = new Float32Array(QUANTUM);
    let held = -1;
    let next = 0;
    for (let start = 0; start < frames; start += QUANTUM) {
      while (next < events.length && events[next].frame < start + QUANTUM) {
        const e = events[next++];
        switch (e.kind) {
          case 'on':
            voice.push(e.frame, EventType.NoteOn, e.note, e.velocity, held >= 0 ? OPENRB338_SLIDE_ARG : 0);
            held = e.note;
            break;
          case 'off':
            voice.push(e.frame, EventType.NoteOff, e.note, 0);
            if (e.note === held) held = -1;
            break;
          case 'param':
            voice.push(e.frame, EventType.Param, e.id, e.value);
            break;
          case 'alloff': // an ALL_NOTES_OFF record on its frame
            voice.push(e.frame, EventType.AllNotesOff, 0, 0);
            held = -1;
            break;
          case 'rest': // opens no gate: `held` stays as it is
            voice.push(e.frame, EventType.NoteOn, e.note, e.velocity, restArg(e.slide));
            break;
          case 'restoff':
            voice.push(e.frame, EventType.NoteOff, e.note, 0, restArg(e.slide));
            break;
        }
      }
      voice.render(start, QUANTUM, block, undefined, 1);
      out.set(block, start);
    }
    return out.subarray(0, script.totalFrames);
  } finally {
    voice.destroy();
  }
}
