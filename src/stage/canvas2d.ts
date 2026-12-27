/**
 * The simple STAGE for a browser without WebGPU: the same scenes from the same
 * timeline, painted with Canvas2D. No bloom and no trail, and a lamp only
 * brightens what is under it.
 */
import type { StageTimeline } from './timeline';
import { drawScene } from './scenes';
import { INSTANCE_FLOATS, KIND_ARC, KIND_BOX, KIND_FRAME, KIND_GLOW, KIND_GLYPH, createSceneFrame, type GlyphSet, type SceneView } from './scenes/draw';
import { stageFont } from './gpu/glyphAtlas';
import type { StageRenderOptions } from './gpu/stageRenderer';

/** Linear light → a CSS colour; brighter than white goes white the way the filmic curve does. */
function css(r: number, g: number, b: number, exposure: number, alpha: number): string {
  const channel = (v: number): number => {
    const x = Math.max(0, v * exposure);
    return Math.round(255 * Math.min(1, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)) ** (1 / 2.2));
  };
  return `rgba(${channel(r)},${channel(g)},${channel(b)},${alpha})`;
}

export interface Stage2dRenderer {
  render(tl: StageTimeline, time: number, options: Pick<StageRenderOptions, 'scene' | 'calm' | 'flashes'>): void;
}

export function createStage2dRenderer(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, glyphs: GlyphSet): Stage2dRenderer {
  const frame = createSceneFrame();
  return {
    render(tl, time, { scene, calm, flashes }) {
      const { width, height } = ctx.canvas;
      const view: SceneView = { aspect: width / height, calm, flashes, glyphs };
      drawScene(scene, tl, time, view, frame);
      const [camX, camY, zoom, roll] = frame.camera;
      const unit = height / 2;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = css(...frame.background, frame.exposure, 1);
      ctx.fillRect(0, 0, width, height);
      ctx.textAlign = 'center';

      const { data, runs } = frame.base;
      let index = 0;
      runs.forEach((count, run) => {
        const lamp = run % 2 === 1;
        for (let k = 0; k < count; k++, index++) {
          const at = index * INSTANCE_FLOATS;
          const [cx, cy, hx, hy, rot, kind, a, b, r, g, bl, alpha, add, c, , z] = data.subarray(at, at + INSTANCE_FLOATS);
          const strength = 1 + (zoom - 1) * z;
          const cos = Math.cos(roll * z);
          const sin = Math.sin(roll * z);
          // Scene units (y up) → pixels (y down), through the camera.
          ctx.setTransform(unit * strength * cos, -unit * strength * sin, -unit * strength * sin, -unit * strength * cos, width / 2 + unit * (cos * camX - sin * camY) * z, height / 2 - unit * (sin * camX + cos * camY) * z);
          ctx.translate(cx, cy);
          ctx.rotate(rot);
          ctx.globalCompositeOperation = lamp ? 'overlay' : add > 0 ? 'lighter' : 'source-over';
          const color = css(r, g, bl, frame.exposure, kind === KIND_BOX || kind === KIND_GLYPH ? alpha : 1);
          if (kind === KIND_GLOW) {
            ctx.scale(hx, hy);
            const falloff = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
            falloff.addColorStop(0, css(r, g, bl, frame.exposure, alpha * 0.8));
            falloff.addColorStop(0.5, css(r, g, bl, frame.exposure, alpha * 0.32));
            falloff.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = falloff;
            ctx.fillRect(-1, -1, 2, 2);
          } else if (kind === KIND_ARC) {
            ctx.beginPath();
            ctx.arc(0, 0, hx, Math.PI / 2 - a, Math.PI / 2 - a - b, true);
            ctx.lineWidth = c;
            ctx.strokeStyle = color;
            ctx.stroke();
          } else if (kind === KIND_GLYPH) {
            ctx.scale(hx / 50, -hy / 50);
            ctx.font = stageFont(100);
            ctx.fillStyle = color;
            ctx.fillText(glyphs.chars[a] ?? '', 0, 36);
          } else {
            ctx.beginPath();
            const inset = kind === KIND_FRAME ? c / 2 : 0;
            ctx.roundRect(-hx + inset, -hy + inset, 2 * (hx - inset), 2 * (hy - inset), a);
            if (kind === KIND_FRAME) {
              ctx.lineWidth = c;
              ctx.strokeStyle = color;
              ctx.stroke();
            } else {
              ctx.fillStyle = color;
              ctx.fill();
            }
          }
        }
      });
    },
  };
}
