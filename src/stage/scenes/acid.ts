/** ACID: the 303 lines as ribbons of light; a slide bends the ribbon, an accent flares. */
import { STAGE_DRUMS, STAGE_VOICES, lastAt, laneAt, stageRandom, stepAt, stepSecondsAt, type StageNote, type StageTimeline, type StageVoice } from '../timeline';
import { DRUM_COLOR, VOICE_COLOR, WHITE, blend, clamp01, filterColor, flashLevel, hitLevel, hue, mix, openness, scale, sectionHue, smooth, softStart } from './common';
import type { SceneFrame, SceneView } from './draw';

const GLIDE_SEGMENTS = 14;
const LIVE_SEGMENTS = 28;
const SPARKS = 9;
const FRAMES = 7;

interface RibbonStyle {
  /** Vertical middle and half height of the area the ribbons share. */
  y: number;
  height: number;
  gain: number;
  width: number;
}

/** Song seconds → x. The picture scrolls past the playhead; calm turns pages instead. */
function timeAxis(tl: StageTimeline, t: number, view: SceneView): { x: (time: number) => number; from: number; to: number } {
  const steps = view.aspect > 1.2 ? 36 : view.aspect > 0.8 ? 24 : 16;
  const span = steps * tl.stepSeconds;
  const perSecond = (2 * view.aspect) / span;
  if (view.calm) {
    const page = Math.floor(Math.max(0, t) / span) * span;
    return { x: (time) => -view.aspect + (time - page) * perSecond, from: page, to: page + span };
  }
  const head = -0.3 * view.aspect;
  return { x: (time) => head + (time - t) * perSecond, from: t - span * 0.4, to: t + span * 0.7 };
}

/** Pitch at `time` inside a note: a slide leaves the last pitch and arrives over the note's first half. */
function pitchAt(note: StageNote, time: number, stepSeconds: number): number {
  if (note.from === null) return note.midi;
  const glide = Math.min(stepSeconds, (note.end - note.t) * 0.6);
  return mix(note.from, note.midi, smooth((time - note.t) / glide));
}

/** The ribbons of every voice that has notes. Also the backdrop of WORDS. */
export function drawRibbons(tl: StageTimeline, t: number, view: SceneView, frame: SceneFrame, style: RibbonStyle): void {
  const { base, glow } = frame;
  const axis = timeAxis(tl, t, view);
  const playing = STAGE_VOICES.filter((voice) => tl.notes[voice].length > 0);
  const band = style.height / Math.max(1, playing.length);
  playing.forEach((voice, row) => {
    const notes = tl.notes[voice];
    let low = 127;
    let high = 0;
    for (const n of notes) {
      low = Math.min(low, n.midi);
      high = Math.max(high, n.midi);
    }
    const middle = style.y + style.height - band * (2 * row + 1);
    const perSemitone = (band * 1.4) / Math.max(12, high - low);
    const y = (midi: number): number => middle + (midi - (low + high) / 2) * perSemitone;
    const colorAt = (time: number): { open: number; rgb: ReturnType<typeof filterColor> } => {
      const open = openness(laneAt(tl, voice, 'cutoff', time));
      return { open, rgb: filterColor(VOICE_COLOR[voice], open) };
    };

    for (let i = Math.max(0, lastAt(notes, axis.from) - 4); i < notes.length && notes[i].t < axis.to; i++) {
      const note = notes[i];
      if (note.end < axis.from) continue;
      const live = t >= note.t && t < note.end;
      const age = t - note.t;
      const glide = stepSecondsAt(tl, note.t);
      // Ahead of the playhead the line is only hinted at; behind it, it cools.
      const heat = live ? 1 : age < 0 ? 0.1 : mix(0.16, 0.7, Math.exp((note.end - t) / 0.5));
      const { open, rgb } = colorAt(live ? t : age < 0 ? note.t : note.end);
      const width = style.width * (0.5 + open) * (1 + note.accent * 0.7) * (live ? 1.25 : 1);
      const res = laneAt(tl, voice, 'resonance', note.t);
      const segments = live && !view.calm ? LIVE_SEGMENTS : note.from !== null ? GLIDE_SEGMENTS : 1;
      const at = (k: number): [number, number] => {
        const time = mix(note.t, note.end, k / segments);
        // The filter's ring, drawn: a ripple that dies away with the note.
        const ring = live && !view.calm ? Math.sin((time - note.t) * 90) * (0.004 + res * 0.03) * Math.exp(-age / 0.18) * Math.sin((k / segments) * Math.PI) : 0;
        return [axis.x(time), y(pitchAt(note, time, glide)) + ring];
      };
      const color = scale(rgb, heat * style.gain * (live ? 2.2 : 1));
      let [x0, y0] = at(0);
      if (note.from !== null && i > 0 && notes[i - 1].end < note.t) base.line(axis.x(notes[i - 1].end), y(note.from), x0, y0, width * 0.6, color, { z: 0.6 });
      for (let k = 1; k <= segments; k++) {
        const [x1, y1] = at(k);
        base.line(x0, y0, x1, y1, width, color, { z: 0.6 });
        if (live) glow.line(x0, y0, x1, y1, width * 0.8, color, { z: 0.6 });
        x0 = x1;
        y0 = y1;
      }
      if (live) {
        const hx = axis.x(t);
        const hy = y(pitchAt(note, t, glide));
        const size = 0.12 + open * 0.14;
        base.glow(hx, hy, size, size, scale(rgb, 0.9 * style.gain), { z: 0.6 });
        base.box(hx, hy, width * 1.5, width * 1.5, 1, scale(rgb, 3 * style.gain), { z: 0.6 });
      }
      if (note.accent > 0 && age >= 0 && age < 0.9) flare(tl, frame, view, voice, i, note, age, axis.x(view.calm ? note.t : t - age), y(note.midi), scale(rgb, style.gain));
    }
  });
}

function flare(tl: StageTimeline, frame: SceneFrame, view: SceneView, voice: StageVoice, index: number, note: StageNote, age: number, x: number, y: number, rgb: ReturnType<typeof filterColor>): void {
  const power = note.accent * softStart(age, view) * Math.exp(-age / 0.16);
  const reach = 0.1 + note.accent * 0.3;
  frame.base.glow(x, y, reach, reach, scale(rgb, power * 2.2), { z: 0.6 });
  frame.base.glow(x, y, reach * 3, 0.012, scale(rgb, power * 3), { z: 0.6 });
  if (view.calm) return;
  const salt = STAGE_VOICES.indexOf(voice);
  for (let k = 0; k < SPARKS; k++) {
    const angle = stageRandom(tl, salt, index, k, 1) * Math.PI * 2;
    const speed = (0.25 + stageRandom(tl, salt, index, k, 2) * 0.9) * note.accent;
    const slow = (1 - Math.exp(-age * 5)) / 5;
    const px = x + Math.cos(angle) * speed * slow * 2;
    const py = y + Math.sin(angle) * speed * slow * 2 - age * age * 0.35;
    const size = 0.007 * clamp01(1 - age / 0.8);
    frame.glow.box(px, py, size, size, 1, scale(rgb, 3), { z: 0.6 });
    frame.base.box(px, py, size, size, 1, scale(rgb, 3), { z: 0.6 });
  }
}

/** Frames going back into the dark. They drift with the beat, and a kick pushes them. */
export function drawRoom(tl: StageTimeline, t: number, view: SceneView, frame: SceneFrame, gain: number): void {
  const color = blend(hue(sectionHue(tl, t)), WHITE, 0.08);
  const kick = hitLevel(tl, 'kick', t, 0.16, view);
  const drift = view.calm ? 0 : (stepAt(tl, Math.max(0, t)) / 16) % 1;
  frame.background = scale(color, 0.012 * gain);
  for (let k = 0; k < FRAMES; k++) {
    const depth = (k + 1 - drift) / FRAMES;
    const size = 0.16 / Math.max(0.05, depth) ** 1.15;
    const fade = clamp01(depth * 3) * (1 - depth);
    frame.base.frame(0, 0, size * view.aspect, size, 0.05 * size, 0.004 + 0.004 * size, scale(color, fade * gain * (0.25 + kick * 0.9)), {
      add: 1, soft: 0.004, z: 0.3 + (1 - depth) * 0.9,
    });
  }
  frame.camera = view.calm ? [0, 0, 1, 0] : [0, -0.02 * kick, 1 + 0.05 * kick, 0.012 * Math.sin((stepAt(tl, t) / 64) * Math.PI * 2)];
}

/** The drum rows along the bottom edge, passing the same playhead. */
function drawDrums(tl: StageTimeline, t: number, view: SceneView, frame: SceneFrame): void {
  const axis = timeAxis(tl, t, view);
  STAGE_DRUMS.forEach((drum, row) => {
    const hits = tl.hits[drum];
    const y = -0.94 + (3 - row) * 0.045;
    for (let i = Math.max(0, lastAt(hits, axis.from)); i < hits.length && hits[i].t < axis.to; i++) {
      const age = t - hits[i].t;
      const lit = age < 0 ? 0 : softStart(age, view) * Math.exp(-age / 0.15);
      const size = 0.008 + 0.012 * lit * hits[i].velocity;
      frame.base.box(axis.x(hits[i].t), y, size, size, size * 0.3, scale(DRUM_COLOR[drum], 0.12 + lit * 2.5), { z: 0.3 });
    }
  });
}

export function acidScene(tl: StageTimeline, t: number, view: SceneView, frame: SceneFrame): void {
  drawRoom(tl, t, view, frame, 1);
  const snare = hitLevel(tl, 'snare', t, 0.09, view);
  if (snare > 0.01) frame.base.glow(0, 0, view.aspect * 1.1, 0.02 + 0.03 * snare, scale(DRUM_COLOR.snare, snare * 0.35), { z: 0.3 });
  drawRibbons(tl, t, view, frame, { y: 0.1, height: view.aspect < 0.8 ? 0.78 : 0.72, gain: 1, width: 0.011 });
  drawDrums(tl, t, view, frame);
  // The trail travels with the ribbons, so light left behind stays on the note that made it.
  const { x } = timeAxis(tl, t, view);
  frame.trail = view.calm ? { keep: 0.02, grow: 0, drift: 0, gain: 0.12 } : { keep: 0.05, grow: 0.3, drift: x(0) - x(1), gain: 0.5 };
  frame.exposure = 1 + 0.55 * flashLevel(tl, t, view);
  frame.bloom = 0.8;
}
