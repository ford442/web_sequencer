/** PANEL: the white chassis in a dark room, lit by nothing but the pattern it plays. */
import { STAGE_DRUMS, STAGE_KNOBS, STAGE_VOICES, bpmAt, laneAt, lastAt, mapOf, secondsAt, stepAt, stepSecondsAt, type StageTimeline, type StageVoice } from '../timeline';
import { DRUM_COLOR, VOICE_COLOR, WHITE, blend, drawText, filterColor, flashLevel, hex, hitLevel, hue, mix, openness, scale, sectionHue, softStart } from './common';
import type { Rgb, SceneFrame, SceneView } from './draw';

/** `src/styles/chassis.css`, in linear light. */
const BODY = hex(0xeceef0);
const WELL = hex(0x1b1d21);
const WELL_EDGE = hex(0x0b0c0e);
const PRINT = hex(0x575b62);
const PRINT_RED = hex(0xb3262e);
const KEY = hex(0xf4f5f6);
const LED_RED = hex(0xff3b3b);

const COLUMNS = 16;
const KNOB_TEXT = { cutoff: 'CUTOFF', resonance: 'RES', decay: 'DECAY', drive: 'DRIVE' };
const VOICE_TEXT: Record<StageVoice, string> = { partA: 'SYNTH A', partB: 'SYNTH B', bass2: 'BASS 2' };
const DRUM_TEXT = { kick: 'BD', snare: 'SD', closedHat: 'CH', openHat: 'OH' };

interface Area { x: number; y: number; hx: number; hy: number }
interface Layout { body: Area; well: Area; knobs: Area; pads: Area; keys: Area; keyRows: number }

/** `x y hx hy` of each block as a share of the body, wide and tall. */
function layoutFor(aspect: number): Layout {
  const wide = aspect > 1.2;
  const hx = wide ? Math.min(1.62, aspect * 0.93) : aspect * 0.92;
  const hy = wide ? 0.86 : Math.min(0.93, hx * 1.55);
  const at = (x: number, y: number, w: number, h: number): Area => ({ x: x * hx, y: y * hy, hx: w * hx, hy: h * hy });
  const body = { x: 0, y: 0, hx, hy };
  return wide
    ? { body, well: at(-0.37, 0.37, 0.56, 0.42), knobs: at(0.6, 0.22, 0.34, 0.58), pads: at(-0.37, -0.34, 0.56, 0.18), keys: at(0, -0.76, 0.93, 0.13), keyRows: 1 }
    : { body, well: at(0, 0.54, 0.92, 0.28), knobs: at(0, -0.03, 0.92, 0.27), pads: at(0, -0.45, 0.92, 0.11), keys: at(0, -0.78, 0.92, 0.15), keyRows: 2 };
}

/** How brightly `voice` sounds at `t`: its latest note's envelope. */
function voiceLevel(tl: StageTimeline, voice: StageVoice, t: number, view: SceneView): { level: number; accent: number } {
  const notes = tl.notes[voice];
  const note = notes[lastAt(notes, t)];
  if (!note) return { level: 0, accent: 0 };
  const start = softStart(t - note.t, view);
  const tail = t < note.end ? mix(1, 0.55, (t - note.t) / (note.end - note.t)) : 0.55 * Math.exp((note.end - t) / 0.12);
  return { level: tail * note.velocity * start, accent: note.accent * start * Math.exp((note.t - t) / 0.14) };
}

function knob(frame: SceneFrame, view: SceneView, x: number, y: number, r: number, value: number, rgb: Rgb, lit: number, label: string): void {
  const { base } = frame;
  base.box(x + r * 0.08, y - r * 0.22, r * 1.12, r * 1.12, r * 1.12, WELL_EDGE, { alpha: 0.45, soft: r * 0.4 });
  // LED collar: dim all round, bright up to the value.
  const sweep = Math.PI * 1.5;
  base.arc(x, y, r * 1.36, r * 0.1, -sweep / 2, sweep, scale(WELL, 1.2));
  if (value > 0.005) base.arc(x, y, r * 1.36, r * 0.1, -sweep / 2, sweep * value, scale(rgb, 0.7 + lit * 2.4));
  base.box(x, y, r, r, r, scale(WELL, 1.6), { shade: 0.7 });
  base.box(x, y, r * 0.78, r * 0.78, r, scale(WELL, 2.4), { shade: 0.5 });
  const angle = Math.PI / 2 - (value - 0.5) * sweep;
  base.line(x + Math.cos(angle) * r * 0.4, y + Math.sin(angle) * r * 0.4, x + Math.cos(angle) * r * 0.88, y + Math.sin(angle) * r * 0.88, r * 0.06, blend(KEY, rgb, lit * 0.6));
  drawText(base, view, label, x, y - r * 1.75, r * 0.52, PRINT);
}

export function panelScene(tl: StageTimeline, t: number, view: SceneView, frame: SceneFrame): void {
  const { base, glow } = frame;
  const { body, well, knobs, pads, keys, keyRows } = layoutFor(view.aspect);
  const room = hue(sectionHue(tl, t));
  const kick = hitLevel(tl, 'kick', t, 0.15, view);
  // Before the first beat (-1) the first bar is shown, with no key lit.
  const step = Math.max(-1, Math.min(tl.totalSteps - 1, Math.floor(stepAt(tl, t))));
  // The bar being played; a long one takes another page every sixteen steps.
  const bar = mapOf(tl).gridAt(Math.max(0, step));
  const page = bar.startStep + Math.floor((Math.max(0, step) - bar.startStep) / COLUMNS) * COLUMNS;
  const columns = Math.min(COLUMNS, bar.startStep + bar.stepsPerBar - page);
  const drums = STAGE_DRUMS.map((drum) => hitLevel(tl, drum, t, drum === 'openHat' ? 0.2 : 0.1, view));
  const voices = STAGE_VOICES.map((voice) => {
    const open = openness(laneAt(tl, voice, 'cutoff', t));
    return { voice, open, ...voiceLevel(tl, voice, t, view), rgb: filterColor(VOICE_COLOR[voice], open) };
  });

  frame.background = scale(room, 0.006);
  base.glow(0, -0.1, view.aspect * 1.3, 1.3, scale(room, 0.05 + 0.05 * kick), { z: 0.3 });
  // The body stands in near-darkness; every `light` below is a lamp on it.
  base.box(body.x, body.y - 0.05, body.hx + 0.02, body.hy + 0.02, 0.09, [0, 0, 0], { alpha: 0.7, soft: 0.12 });
  base.box(body.x, body.y, body.hx, body.hy, 0.07, scale(BODY, 0.13), { shade: 0.35 });
  base.frame(body.x, body.y, body.hx, body.hy, 0.07, 0.006, scale(WHITE, 0.3), { soft: 0.003 });
  base.light(body.x - body.hx * 0.3, body.hy, body.hx * 1.4, body.hy * 1.5, scale(WHITE, 0.55));

  // Lamps first, so that everything printed on the body is lit with it.
  const padAt = (i: number): Area => ({ x: pads.x + ((i - 1.5) / 2) * pads.hx, y: pads.y, hx: pads.hx * 0.215, hy: pads.hy });
  const rowY = (row: number): number => knobs.y + knobs.hy * (0.72 - row * 0.67);
  drums.forEach((level, i) => {
    const pad = padAt(i);
    if (level > 0.01) base.light(pad.x, pad.y, 0.75, 0.6, scale(DRUM_COLOR[STAGE_DRUMS[i]], level * 2.6));
  });
  voices.forEach(({ level, accent, rgb }, row) => {
    if (level > 0.01) {
      base.light(knobs.x, rowY(row), knobs.hx * 1.7, 0.42, scale(rgb, level * 1.5));
      base.light(well.x, well.y, well.hx * 1.6, well.hy * 1.9, scale(rgb, level * 0.6 + accent * 1.6));
    }
  });

  const title = Math.min(body.hx, body.hy) * 0.09;
  drawText(base, view, 'HYPHON', body.x - body.hx * 0.92, body.y + body.hy * 0.91, title, PRINT_RED, { align: 0 });
  drawText(base, view, `${Math.round(bpmAt(tl, t))} BPM`, body.x + body.hx * 0.92, body.y + body.hy * 0.91, title * 0.6, PRINT, { align: 1 });

  // Display well: one row per part, one column per step of this bar.
  base.box(well.x, well.y, well.hx, well.hy, 0.03, WELL_EDGE);
  base.box(well.x, well.y, well.hx - 0.008, well.hy - 0.008, 0.024, scale(WELL, 0.5), { shade: -0.3 });
  const rows = STAGE_VOICES.length + STAGE_DRUMS.length;
  const cell = { hx: (well.hx * 0.94) / COLUMNS, hy: (well.hy * 0.88) / rows };
  const cellAt = (column: number, row: number): [number, number] => [well.x + (2 * column + 1 - COLUMNS) * cell.hx, well.y + (rows - 1 - 2 * row) * cell.hy];
  if (step >= 0) base.box(cellAt(step - page, 0)[0], well.y, cell.hx, well.hy * 0.94, 0.01, scale(room, 0.09), { add: 1 });
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const [x, y] = cellAt(column, row);
      base.box(x, y, cell.hx * 0.78, cell.hy * 0.62, 0.008, scale(WELL, (page - bar.startStep + column) % bar.stepsPerBeat === 0 ? 1.7 : 1.1));
    }
  }
  const from = secondsAt(tl, page);
  const to = secondsAt(tl, page + columns);
  const lamp = (row: number, start: number, end: number, rgb: Rgb): void => {
    const a = Math.max(0, Math.round(stepAt(tl, start) - page));
    const b = Math.min(columns, Math.max(a + 1, Math.round(stepAt(tl, end) - page)));
    if (a >= columns) return;
    const [x0, y] = cellAt(a, row);
    const [x1] = cellAt(b - 1, row);
    const sounding = t >= start && t < Math.max(end, start + stepSecondsAt(tl, start));
    const color = scale(rgb, sounding ? 1.2 + 1.8 * softStart(t - start, view) : 0.45);
    base.box((x0 + x1) / 2, y, (x1 - x0) / 2 + cell.hx * 0.78, cell.hy * 0.62, 0.008, color);
    if (sounding) glow.box((x0 + x1) / 2, y, (x1 - x0) / 2 + cell.hx, cell.hy, 0.01, scale(color, 0.6));
  };
  voices.forEach(({ voice, rgb }, row) => {
    const notes = tl.notes[voice];
    for (let i = Math.max(0, lastAt(notes, from) - 2); i < notes.length && notes[i].t < to; i++) {
      if (notes[i].end > from) lamp(row, notes[i].t, notes[i].end, rgb);
    }
  });
  STAGE_DRUMS.forEach((drum, i) => {
    const hits = tl.hits[drum];
    for (let k = lastAt(hits, from - 1e-6) + 1; k < hits.length && hits[k].t < to; k++) lamp(STAGE_VOICES.length + i, hits[k].t, hits[k].t, DRUM_COLOR[drum]);
  });

  // Knobs: a row per voice, turned by its automation.
  const r = Math.min(knobs.hx * 0.13, knobs.hy * 0.16);
  voices.forEach(({ voice, level, accent, rgb }, row) => {
    const y = rowY(row);
    drawText(base, view, VOICE_TEXT[voice], knobs.x - knobs.hx, y + r * 1.85, r * 0.5, PRINT_RED, { align: 0 });
    STAGE_KNOBS.forEach((id, column) => {
      knob(frame, view, knobs.x + ((column - 1.5) / 2) * knobs.hx, y, r, laneAt(tl, voice, id, t), rgb, Math.min(1, level * 0.6 + accent), KNOB_TEXT[id]);
    });
  });

  STAGE_DRUMS.forEach((drum, i) => {
    const pad = padAt(i);
    const level = drums[i];
    const color = DRUM_COLOR[drum];
    const press = 1 - 0.035 * Math.min(1, level) * (view.calm ? 0 : 1);
    base.box(pad.x, pad.y - 0.012, pad.hx * 1.04, pad.hy * 1.06, 0.03, WELL_EDGE, { alpha: 0.8, soft: 0.02 });
    base.box(pad.x, pad.y, pad.hx * press, pad.hy * press, 0.028, blend(scale(WELL, 1.8), scale(color, 1.6), Math.min(1, level)), { shade: 0.35 });
    drawText(base, view, DRUM_TEXT[drum], pad.x, pad.y, pad.hy * 0.62, blend(PRINT, WHITE, Math.min(1, level)));
    if (level > 0.05) glow.box(pad.x, pad.y, pad.hx, pad.hy, 0.03, scale(color, level * 0.5));
  });

  // Step keys: the current one is down and lit.
  const perRow = COLUMNS / keyRows;
  for (let i = 0; i < COLUMNS; i++) {
    const row = Math.floor(i / perRow);
    const x = keys.x + ((2 * (i % perRow) + 1) / perRow - 1) * keys.hx;
    const hy = (keys.hy / keyRows) * 0.72;
    const y = keys.y + (keyRows - 1 - 2 * row) * (keys.hy / keyRows);
    const hx = (keys.hx / perRow) * 0.8;
    const now = page + i === step;
    const lit = now ? softStart(t - secondsAt(tl, step), view) : 0;
    base.box(x, y - 0.01, hx, hy, 0.014, WELL_EDGE, { alpha: 0.7, soft: 0.012 });
    base.box(x, y - lit * 0.006, hx, hy, 0.014, scale(KEY, 0.16 + 0.2 * lit), { shade: 0.25 });
    base.box(x, y + hy * 0.5, hx * 0.3, 0.008, 0.008, now ? scale(LED_RED, 0.3 + 3 * lit) : scale(LED_RED, 0.08));
    if (now) base.light(x, y + hy * 0.5, 0.2, 0.16, scale(LED_RED, 2.2 * lit));
  }

  frame.camera = view.calm ? [0, 0, 1, 0] : [0, -0.012 * kick, 1 + 0.022 * kick, 0.004 * Math.sin((stepAt(tl, t) / 32) * Math.PI)];
  frame.trail = { keep: 0.002, grow: 0, drift: 0, gain: 0.3 };
  frame.exposure = 1 + 0.5 * flashLevel(tl, t, view);
  frame.bloom = 0.55;
}
