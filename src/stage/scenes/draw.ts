/**
 * What a scene hands to a renderer: flat instance data, no GPU objects. The
 * WebGPU renderer draws it in one pipeline; the Canvas2D one walks the same list.
 *
 * Space: y runs -1 (bottom) … 1 (top), x runs -aspect … aspect. Colours are
 * linear light and may exceed 1; the tone map brings them back.
 */
export type Rgb = readonly [number, number, number];

export const KIND_BOX = 0;
export const KIND_GLOW = 1;
export const KIND_ARC = 2;
export const KIND_GLYPH = 3;
export const KIND_FRAME = 4;

/**
 * Floats per instance:
 * `cx cy hx hy | rot kind a b | r g b alpha | add c - z`.
 * `add` 0 = painted over what is below, 1 = added to it.
 */
export const INSTANCE_FLOATS = 16;

export interface ShapeStyle {
  alpha?: number;
  add?: number;
  rot?: number;
  /** Camera parallax: 0 = stays put, 1 = moves with the room. */
  z?: number;
}

export class DrawList {
  data = new Float32Array(256 * INSTANCE_FLOATS);
  count = 0;
  /**
   * Alternating run lengths: painted, lit, painted, lit… A lit instance
   * multiplies the light on what is below it instead of covering it.
   */
  runs: number[] = [0];

  clear(): void {
    this.count = 0;
    this.runs = [0];
  }

  private push(lit: boolean, cx: number, cy: number, hx: number, hy: number, kind: number, a: number, b: number, c: number, rgb: Rgb, s: ShapeStyle): void {
    if (lit !== (this.runs.length % 2 === 0)) this.runs.push(0);
    this.runs[this.runs.length - 1]++;
    const at = this.count * INSTANCE_FLOATS;
    if (at + INSTANCE_FLOATS > this.data.length) {
      const grown = new Float32Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    this.data.set([cx, cy, hx, hy, s.rot ?? 0, kind, a, b, rgb[0], rgb[1], rgb[2], s.alpha ?? 1, s.add ?? 0, c, 0, s.z ?? 1], at);
    this.count++;
  }

  /** Rounded box. `shade` lightens the top edge and darkens the bottom one. */
  box(cx: number, cy: number, hx: number, hy: number, radius: number, rgb: Rgb, s: ShapeStyle & { soft?: number; shade?: number } = {}): void {
    this.push(false, cx, cy, hx, hy, KIND_BOX, Math.min(radius, hx, hy), s.soft ?? 0, s.shade ?? 0, rgb, s);
  }

  /** Outline of a rounded box, `width` thick, inside the box. */
  frame(cx: number, cy: number, hx: number, hy: number, radius: number, width: number, rgb: Rgb, s: ShapeStyle & { soft?: number } = {}): void {
    this.push(false, cx, cy, hx, hy, KIND_FRAME, Math.min(radius, hx, hy), s.soft ?? 0, width, rgb, s);
  }

  line(x0: number, y0: number, x1: number, y1: number, halfWidth: number, rgb: Rgb, s: ShapeStyle & { soft?: number } = {}): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    this.box((x0 + x1) / 2, (y0 + y1) / 2, Math.hypot(dx, dy) / 2 + halfWidth, halfWidth, halfWidth, rgb, { ...s, rot: Math.atan2(dy, dx) });
  }

  /** Light that adds to the picture. */
  glow(cx: number, cy: number, hx: number, hy: number, rgb: Rgb, s: ShapeStyle = {}): void {
    this.push(false, cx, cy, hx, hy, KIND_GLOW, 0, 0, 0, rgb, { add: 1, ...s });
  }

  /** Light that falls on what has been painted so far: dark things stay dark. */
  light(cx: number, cy: number, hx: number, hy: number, rgb: Rgb, s: ShapeStyle = {}): void {
    this.push(true, cx, cy, hx, hy, KIND_GLOW, 0, 0, 0, rgb, s);
  }

  /** Arc of `sweep` radians, clockwise from `start` (0 = up). */
  arc(cx: number, cy: number, radius: number, width: number, start: number, sweep: number, rgb: Rgb, s: ShapeStyle = {}): void {
    this.push(false, cx, cy, radius, radius, KIND_ARC, start, sweep, width, rgb, s);
  }

  /** One character, `size` = half the em box; `index` into the glyph set. */
  glyph(index: number, cx: number, cy: number, hx: number, hy: number, rgb: Rgb, s: ShapeStyle & { soft?: number } = {}): void {
    if (index >= 0) this.push(false, cx, cy, hx, hy, KIND_GLYPH, index, s.soft ?? 0, 0, rgb, s);
  }
}

/** The characters a timeline needs, and how wide each is (in em). */
export interface GlyphSet {
  chars: string;
  advance: readonly number[];
}

/** How the feedback layer moves and fades, per second. */
export interface Trail {
  /** What is left of the light after one second. */
  keep: number;
  /** Growth per second: 0.5 = half as large again. */
  grow: number;
  /** Sideways, scene units per second. */
  drift: number;
  /** How much of it is seen. */
  gain: number;
}

export interface SceneFrame {
  /** The picture. */
  base: DrawList;
  /** The part of it that leaves light behind. */
  glow: DrawList;
  /** What the whole screen stands on. */
  background: Rgb;
  /** `x y zoom roll`. */
  camera: [number, number, number, number];
  trail: Trail;
  /** Scene-wide light: 1, or more on a flash. Only {@link flashLevel} may move it. */
  exposure: number;
  bloom: number;
}

export function createSceneFrame(): SceneFrame {
  return {
    base: new DrawList(), glow: new DrawList(), background: [0, 0, 0], camera: [0, 0, 1, 0],
    trail: { keep: 0.02, grow: 0, drift: 0, gain: 0 }, exposure: 1, bloom: 0.6,
  };
}

export interface SceneView {
  aspect: number;
  /** Reduced motion: no camera, no flashes, no scrolling, slow fades. */
  calm: boolean;
  /** False only when the user has turned the flash limit's flashes off. */
  flashes: boolean;
  glyphs: GlyphSet;
}
