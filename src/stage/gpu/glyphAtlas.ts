import type { StageTimeline } from '../timeline';
import type { GlyphSet } from '../scenes/draw';

/** Everything the scenes print themselves; a lyric adds its own characters. */
const BASE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const MAX_CHARS = 200;
/** One cell holds 1.25 em, like GLYPH_CELL in the shader. */
export const CELL_PX = 160;
export const EM_PX = CELL_PX / 1.25;
export const STAGE_FONT = '800 100px Orbitron, "Arial Black", sans-serif';

export const stageFont = (px: number): string => STAGE_FONT.replace('100px', `${px}px`);

type Canvas2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function context2d(width: number, height: number): Canvas2D {
  const canvas = typeof OffscreenCanvas === 'undefined' ? Object.assign(document.createElement('canvas'), { width, height }) : new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as Canvas2D | null;
  if (!ctx) throw new Error('no 2D canvas to draw the STAGE letters on');
  return ctx;
}

/** The characters `tl` shows and their widths in the STAGE font. */
export function glyphSetFor(tl: StageTimeline): GlyphSet {
  const chars = [...new Set([...BASE_CHARS, ...tl.words.flatMap((w) => w.letters.map((l) => l.char))])]
    .filter((c) => c.length === 1).slice(0, MAX_CHARS).join('');
  const ctx = context2d(1, 1);
  ctx.font = stageFont(100);
  return { chars, advance: [...chars].map((c) => ctx.measureText(c).width / 100) };
}

/** Wait for the display face, so two exports of a song never differ by a font that was still loading. */
export async function stageFontReady(): Promise<void> {
  await Promise.race([
    document.fonts?.load(stageFont(100)).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
}

/** Coverage of every glyph, `columns × rows` cells, one byte per pixel. */
export function rasterizeGlyphs(glyphs: GlyphSet): { data: Uint8Array<ArrayBuffer>; width: number; height: number; columns: number; rows: number } {
  const columns = 10;
  const rows = Math.ceil(glyphs.chars.length / columns);
  const width = columns * CELL_PX;
  const height = rows * CELL_PX;
  const ctx = context2d(width, height);
  ctx.font = stageFont(EM_PX);
  ctx.textAlign = 'center';
  ctx.fillStyle = '#fff';
  const cap = ctx.measureText('H').actualBoundingBoxAscent;
  [...glyphs.chars].forEach((char, i) => {
    ctx.fillText(char, (i % columns + 0.5) * CELL_PX, (Math.floor(i / columns) + 0.5) * CELL_PX + cap / 2);
  });
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i++) data[i] = rgba[i * 4 + 3];
  return { data, width, height, columns, rows };
}
