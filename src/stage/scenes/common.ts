import { lastAt, type StageDrum, type StageTimeline, type StageVoice } from '../timeline';
import type { DrawList, Rgb, SceneView } from './draw';

const LOOK_BACK_SECONDS = 1.2;

export const clamp01 = (v: number): number => (v > 0 ? (v < 1 ? v : 1) : 0);
export const mix = (a: number, b: number, k: number): number => a + (b - a) * k;
export const smooth = (v: number): number => {
  const k = clamp01(v);
  return k * k * (3 - 2 * k);
};
export const scale = (c: Rgb, k: number): Rgb => [c[0] * k, c[1] * k, c[2] * k];
export const blend = (a: Rgb, b: Rgb, k: number): Rgb => [mix(a[0], b[0], k), mix(a[1], b[1], k), mix(a[2], b[2], k)];

/** sRGB hex → linear light. */
export function hex(value: number): Rgb {
  const channel = (shift: number): number => (((value >> shift) & 255) / 255) ** 2.2;
  return [channel(16), channel(8), channel(0)];
}

/** Hue in degrees, full saturation, linear light. */
export function hue(degrees: number): Rgb {
  const channel = (offset: number): number => {
    const k = (offset + degrees / 30) % 12;
    return (0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1))) ** 2.2;
  };
  return [channel(0), channel(8), channel(4)];
}

export const WHITE: Rgb = [1, 1, 1];
/** The colours the sequencer rows have (SONG_MODE_TRACKS), so STAGE reads as the same instrument. */
export const VOICE_COLOR: Record<StageVoice, Rgb> = { partA: hex(0x06b6d4), partB: hex(0xd946ef), bass2: hex(0xff0066) };
export const DRUM_COLOR: Record<StageDrum, Rgb> = { kick: hex(0xf97316), snare: hex(0x22c55e), closedHat: hex(0xeab308), openHat: hex(0xfde047) };

/** A hit's envelope at `t`: 1 at the hit, then an exponential fall. The last few hits add up. */
export function hitLevel(tl: StageTimeline, drum: StageDrum, t: number, fall: number, view: SceneView): number {
  const hits = tl.hits[drum];
  let level = 0;
  for (let i = lastAt(hits, t); i >= 0 && t - hits[i].t < LOOK_BACK_SECONDS; i--) {
    level += hits[i].velocity * softStart(t - hits[i].t, view) * Math.exp((hits[i].t - t) / fall);
  }
  return Math.min(1.4, level);
}

/** Calm: light swells in over 0.15 s instead of jumping. */
export function softStart(age: number, view: SceneView): number {
  return view.calm ? smooth(age / 0.15) : 1;
}

/** Scene-wide light above 1. Only the limited list drives it, so it is the one thing that flashes. */
export function flashLevel(tl: StageTimeline, t: number, view: SceneView): number {
  if (view.calm || !view.flashes) return 0;
  const i = lastAt(tl.flashes, t);
  return i < 0 ? 0 : tl.flashes[i].power * Math.exp((tl.flashes[i].t - t) / 0.09);
}

/** The room's colour: each section has its own, and one turns into the next over half a second. */
export function sectionHue(tl: StageTimeline, t: number): number {
  const i = Math.max(0, lastAt(tl.sections, t));
  // The golden angle keeps neighbours apart however many sections there are.
  const of = (k: number): number => 255 + (tl.sections[k]?.id ?? 0) * 137.5;
  const turn = i > 0 ? smooth((t - tl.sections[i].t) / 0.5) : 1;
  const from = of(Math.max(0, i - 1));
  let delta = (of(i) - from) % 360;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return (((from + delta * turn) % 360) + 360) % 360;
}

/** Filter lanes are linear in Hz; the ear, and so the colour, is not. */
export function openness(cutoff: number): number {
  return clamp01(Math.log2(1 + cutoff * 15) / 4);
}

/** The filter opens the colour: near-dark and saturated when shut, bright and pale when open. */
export function filterColor(base: Rgb, open: number): Rgb {
  return blend(scale(base, 0.35 + open * 1.5), WHITE, open * open * 0.45);
}

export interface TextOptions {
  alpha?: number;
  /** 0 = starts at x, 0.5 = centred. */
  align?: number;
}

/** A line of small print; `size` is the em height. */
export function drawText(out: DrawList, view: SceneView, text: string, x: number, y: number, size: number, rgb: Rgb, { alpha = 1, align = 0.5 }: TextOptions = {}): void {
  const { chars, advance } = view.glyphs;
  const index = [...text].map((c) => chars.indexOf(c));
  const width = (i: number): number => (index[i] < 0 ? 0.4 : advance[index[i]]) * size;
  let at = x - align * index.reduce((sum, _, i) => sum + width(i), 0);
  index.forEach((glyph, i) => {
    out.glyph(glyph, at + width(i) / 2, y, size / 2, size / 2, rgb, { alpha });
    at += width(i);
  });
}
