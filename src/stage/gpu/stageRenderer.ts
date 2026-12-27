/// <reference types="@webgpu/types" />
/**
 * `render(scene, timeline, time, target)` on the shared device.
 *
 * Nothing here knows the wall clock or the frame before: the picture is a
 * function of the timeline and the time. The feedback trail keeps that true.
 * It advances in fixed ticks of song time, and two copies restart in turn and
 * cross-fade, so the state at any tick depends only on the last
 * {@link TRAIL_PERIOD} ticks — which can be replayed for a jump, exactly.
 */
import type { StageTimeline } from '../timeline';
import { drawScene, type StageSceneId } from '../scenes';
import { INSTANCE_FLOATS, createSceneFrame, type DrawList, type GlyphSet, type SceneFrame, type SceneView } from '../scenes/draw';
import { rasterizeGlyphs } from './glyphAtlas';
import { GpuResourceScope } from './resourceScope';
import { BLOOM_WGSL, FINISH_WGSL, SHAPE_WGSL, TRAIL_WGSL } from './shaders';

const HDR: GPUTextureFormat = 'rgba16float';
const TRAIL_RATE = 30;
/** Ticks between two restarts of one trail copy; the other restarts halfway. */
const TRAIL_PERIOD = 40;
const BLOOM_LEVELS = 6;

export interface StageRenderOptions {
  scene: StageSceneId;
  calm: boolean;
  flashes: boolean;
  /**
   * Live playback: never spend more than one trail step on a frame. After a
   * dropped frame or a loop the trail catches up within {@link TRAIL_PERIOD}
   * ticks. Leave it out for an exact frame.
   */
  live?: boolean;
}

interface Targets {
  width: number;
  height: number;
  picture: GPUTexture;
  /** `[copy][ping-pong]`. */
  trails: GPUTexture[][];
  bloom: GPUTexture[];
  finish: GPUBindGroup[];
  fade: GPUBindGroup[][];
  /** `down[i]` reads the texture above level `i`; `up[i]` reads level `i`. */
  down: GPUBindGroup[];
  up: GPUBindGroup[];
}

/** An instance buffer that grows, with the view it is drawn through. */
interface ShapeSource {
  instances: GPUBuffer;
  view: GPUBuffer;
  bind: GPUBindGroup;
}

export interface StageRenderer {
  readonly glyphs: GlyphSet;
  render(tl: StageTimeline, time: number, target: GPUTexture, options: StageRenderOptions): void;
  dispose(): void;
}

export async function createStageRenderer(device: GPUDevice, format: GPUTextureFormat, glyphs: GlyphSet): Promise<StageRenderer> {
  const scope = new GpuResourceScope(device);
  try {
    return await build(device, format, glyphs, scope);
  } catch (error) {
    scope.close();
    throw error;
  }
}

async function build(device: GPUDevice, format: GPUTextureFormat, glyphs: GlyphSet, scope: GpuResourceScope): Promise<StageRenderer> {
  const shapeModule = device.createShaderModule({ code: SHAPE_WGSL });
  const shapeLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
    ],
  });
  const shapePipeline = (color: GPUBlendComponent, alpha: GPUBlendComponent): Promise<GPURenderPipeline> => device.createRenderPipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [shapeLayout] }),
    vertex: {
      module: shapeModule,
      entryPoint: 'shape',
      buffers: [{
        arrayStride: INSTANCE_FLOATS * 4,
        stepMode: 'instance',
        attributes: [0, 1, 2, 3].map((i) => ({ shaderLocation: i, offset: i * 16, format: 'float32x4' as const })),
      }],
    },
    fragment: { module: shapeModule, entryPoint: 'paint', targets: [{ format: HDR, blend: { color, alpha } }] },
    primitive: { topology: 'triangle-strip' },
  });
  const screenPipeline = (code: string, entryPoint: string, target: GPUTextureFormat, blend?: GPUBlendState): Promise<GPURenderPipeline> => {
    const module = device.createShaderModule({ code });
    return device.createRenderPipelineAsync({
      layout: 'auto', vertex: { module, entryPoint: 'screen' }, fragment: { module, entryPoint, targets: [{ format: target, blend }] },
    });
  };
  const over: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };
  const plus: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one' };
  const [paint, light, fade, bright, down, up, finish] = await Promise.all([
    shapePipeline(over, over),
    // dst × (1 + src): a lamp on what is already there.
    shapePipeline({ srcFactor: 'dst', dstFactor: 'one' }, { srcFactor: 'zero', dstFactor: 'one' }),
    screenPipeline(TRAIL_WGSL, 'fade', HDR),
    screenPipeline(BLOOM_WGSL, 'bright', HDR),
    screenPipeline(BLOOM_WGSL, 'down', HDR),
    screenPipeline(BLOOM_WGSL, 'up', HDR, { color: plus, alpha: plus }),
    screenPipeline(FINISH_WGSL, 'finish', format),
  ]);

  const linear = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  const sheet = rasterizeGlyphs(glyphs);
  const atlas = scope.texture(sheet.width, sheet.height, 'r8unorm', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
  device.queue.writeTexture({ texture: atlas }, sheet.data, { bytesPerRow: sheet.width }, [sheet.width, sheet.height]);

  const uniform = (floats: number): GPUBuffer => scope.buffer(floats * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const instanceBuffer = (bytes: number): GPUBuffer => scope.buffer(bytes, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
  const shapeSource = (): ShapeSource => {
    const view = uniform(8);
    return {
      view, instances: instanceBuffer(1024 * INSTANCE_FLOATS * 4),
      bind: device.createBindGroup({
        layout: shapeLayout, entries: [{ binding: 0, resource: { buffer: view } }, { binding: 1, resource: atlas.createView() }, { binding: 2, resource: linear }],
      }),
    };
  };
  const pictureShapes = shapeSource();
  const trailShapes = shapeSource();
  const fadeUniform = uniform(4);
  const finishUniform = uniform(8);
  const now = createSceneFrame();
  const tickFrame = createSceneFrame();

  let targets: Targets | null = null;
  /** The tick both trail copies stand at, and which half of each pair holds it. */
  let trail: { tick: number; side: number; tl: StageTimeline; key: string } | null = null;

  const releaseTargets = (): void => {
    if (!targets) return;
    for (const t of [targets.picture, ...targets.trails.flat(), ...targets.bloom]) scope.release(t);
    targets = null;
    trail = null;
  };

  const targetsFor = (width: number, height: number): Targets => {
    if (targets?.width === width && targets.height === height) return targets;
    releaseTargets();
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    const half = (n: number, level: number): number => Math.max(1, n >> level);
    const picture = scope.texture(width, height, HDR, usage);
    const trails = [0, 1].map(() => [0, 1].map(() => scope.texture(half(width, 1), half(height, 1), HDR, usage)));
    const levels = Math.max(1, Math.min(BLOOM_LEVELS, Math.floor(Math.log2(Math.min(width, height))) - 2));
    const bloom = Array.from({ length: levels }, (_, i) => scope.texture(half(width, i + 1), half(height, i + 1), HDR, usage));
    const read = (pipeline: GPURenderPipeline, texture: GPUTexture): GPUBindGroup => device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: texture.createView() }, { binding: 1, resource: linear }],
    });
    targets = {
      width, height, picture, trails, bloom,
      down: bloom.map((_, i) => read(i === 0 ? bright : down, i === 0 ? picture : bloom[i - 1])),
      up: bloom.map((texture) => read(up, texture)),
      fade: trails.map((pair) => pair.map((texture) => device.createBindGroup({
        layout: fade.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: fadeUniform } }, { binding: 1, resource: texture.createView() }, { binding: 2, resource: linear }],
      }))),
      finish: [0, 1].map((side) => device.createBindGroup({
        layout: finish.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: finishUniform } }, { binding: 1, resource: linear },
          ...[picture, bloom[0], trails[0][side], trails[1][side]].map((texture, i) => ({ binding: i + 2, resource: texture.createView() })),
        ],
      })),
    };
    return targets;
  };

  const upload = (source: ShapeSource, list: DrawList, camera: SceneFrame['camera'], aspect: number, height: number): void => {
    const bytes = list.count * INSTANCE_FLOATS * 4;
    if (bytes > source.instances.size) {
      scope.release(source.instances);
      source.instances = instanceBuffer(list.data.byteLength);
    }
    device.queue.writeBuffer(source.view, 0, new Float32Array([1 / aspect, 2 / height, sheet.columns, sheet.rows, ...camera]));
    if (bytes > 0) device.queue.writeBuffer(source.instances, 0, list.data as Float32Array<ArrayBuffer>, 0, list.count * INSTANCE_FLOATS);
  };

  const drawShapes = (pass: GPURenderPassEncoder, source: ShapeSource, list: DrawList): void => {
    pass.setBindGroup(0, source.bind);
    pass.setVertexBuffer(0, source.instances);
    let first = 0;
    list.runs.forEach((count, i) => {
      if (count > 0) {
        pass.setPipeline(i % 2 === 0 ? paint : light);
        pass.draw(4, count, 0, first);
      }
      first += count;
    });
  };

  const into = (encoder: GPUCommandEncoder, texture: GPUTexture, clear: readonly number[] | null): GPURenderPassEncoder => encoder.beginRenderPass({
    colorAttachments: [{ view: texture.createView(), loadOp: clear ? 'clear' : 'load', clearValue: clear ? [clear[0], clear[1], clear[2], 1] : undefined, storeOp: 'store' }],
  });

  const screenPass = (encoder: GPUCommandEncoder, texture: GPUTexture, pipeline: GPURenderPipeline, bind: GPUBindGroup, load = false): void => {
    const pass = into(encoder, texture, load ? null : [0, 0, 0]);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bind);
    pass.draw(3);
    pass.end();
  };

  /** Move both trail copies on to `tick`; `fresh` skips what they held before. */
  const stepTrail = (t: Targets, tl: StageTimeline, tick: number, side: number, elapsed: number, view: SceneView, scene: StageSceneId, fresh: boolean): void => {
    drawScene(scene, tl, tick / TRAIL_RATE, view, tickFrame);
    const { keep, grow, drift } = tickFrame.trail;
    upload(trailShapes, tickFrame.glow, tickFrame.camera, view.aspect, t.height >> 1);
    device.queue.writeBuffer(fadeUniform, 0, new Float32Array([keep ** elapsed, 1 + grow * elapsed, drift * elapsed, view.aspect]));
    const encoder = device.createCommandEncoder();
    [0, 1].forEach((copy) => {
      const pass = into(encoder, t.trails[copy][side], [0, 0, 0]);
      if (!fresh && (tick + copy * (TRAIL_PERIOD / 2)) % TRAIL_PERIOD !== 0) {
        pass.setPipeline(fade);
        pass.setBindGroup(0, t.fade[copy][1 - side]);
        pass.draw(3);
      }
      drawShapes(pass, trailShapes, tickFrame.glow);
      pass.end();
    });
    device.queue.submit([encoder.finish()]);
  };

  const advanceTrail = (t: Targets, tl: StageTimeline, time: number, view: SceneView, options: StageRenderOptions): number => {
    const tick = Math.floor(time * TRAIL_RATE + 1e-6);
    const key = `${options.scene}${options.calm}`;
    const known = trail?.tl === tl && trail.key === key ? trail : null;
    if (known?.tick === tick) return known.side;
    if (options.live && trail) {
      const side = 1 - trail.side;
      const elapsed = known && tick > known.tick ? Math.min(0.5, (tick - known.tick) / TRAIL_RATE) : 1 / TRAIL_RATE;
      // Standing ready before the first beat, nothing is left over from the last run.
      stepTrail(t, tl, tick, side, elapsed, view, options.scene, time < 0);
      trail = { tick, side, tl, key };
      return side;
    }
    // Both copies have restarted at least once over the last period, so replaying it is exact.
    const replayFrom = options.live ? tick : tick - TRAIL_PERIOD + 1;
    const near = known && known.tick < tick && known.tick >= replayFrom - 1;
    let from = near ? known.tick + 1 : replayFrom;
    let side = near ? known.side : 1;
    let fresh = !near;
    for (; from <= tick; from++) {
      side = 1 - side;
      stepTrail(t, tl, from, side, 1 / TRAIL_RATE, view, options.scene, fresh);
      fresh = false;
    }
    trail = { tick, side, tl, key };
    return side;
  };

  return {
    glyphs,
    render(tl, time, target, options) {
      const t = targetsFor(target.width, target.height);
      const aspect = target.width / target.height;
      const view: SceneView = { aspect, calm: options.calm, flashes: options.flashes, glyphs };
      const side = advanceTrail(t, tl, time, view, options);
      drawScene(options.scene, tl, time, view, now);
      upload(pictureShapes, now.base, now.camera, aspect, target.height);

      const position = time * TRAIL_RATE;
      const beyond = Math.max(0, position - Math.floor(position + 1e-6)) / TRAIL_RATE;
      const cycle = (((position % TRAIL_PERIOD) + TRAIL_PERIOD) % TRAIL_PERIOD) / TRAIL_PERIOD;
      device.queue.writeBuffer(finishUniform, 0, new Float32Array([
        now.exposure, now.bloom, now.trail.gain * now.trail.keep ** beyond, aspect,
        1 - Math.abs(2 * cycle - 1), 1 + now.trail.grow * beyond, now.trail.drift * beyond, 0,
      ]));

      const encoder = device.createCommandEncoder();
      const pass = into(encoder, t.picture, now.background);
      drawShapes(pass, pictureShapes, now.base);
      pass.end();
      t.bloom.forEach((level, i) => screenPass(encoder, level, i === 0 ? bright : down, t.down[i]));
      for (let i = t.bloom.length - 1; i > 0; i--) screenPass(encoder, t.bloom[i - 1], up, t.up[i], true);
      screenPass(encoder, target, finish, t.finish[side]);
      device.queue.submit([encoder.finish()]);
    },
    dispose() {
      targets = null;
      trail = null;
      scope.close();
    },
  };
}
