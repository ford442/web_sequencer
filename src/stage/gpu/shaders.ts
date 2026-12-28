/** WGSL for the STAGE renderer: one instanced shape pipeline and the full-screen passes. */
import { HDR_PEAK } from '../flashLimit';

const FULLSCREEN = /* wgsl */ `
  struct Screen { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
  @vertex fn screen(@builtin(vertex_index) i: u32) -> Screen {
    let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
    return Screen(vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0), uv);
  }
`;

/**
 * `perSample` shades every sample of a multisampled target. Multisampling alone
 * would change nothing here: it smooths the edges of triangles, and the edges
 * that show are drawn by the fragment shader, well inside its quad.
 */
export const shapeWgsl = (perSample: boolean): string => /* wgsl */ `
  struct View {
    // 1/aspect, one pixel in scene units, glyph columns, glyph rows
    size: vec4f,
    // x, y, zoom, roll
    camera: vec4f,
  }
  @group(0) @binding(0) var<uniform> view: View;
  @group(0) @binding(1) var atlas: texture_2d<f32>;
  @group(0) @binding(2) var linear: sampler;

  struct Shape {
    @builtin(position) pos: vec4f,
    @location(0) ${perSample ? '@interpolate(perspective, sample) ' : ''}p: vec2f,
    @location(1) @interpolate(flat) half: vec2f,
    @location(2) @interpolate(flat) kind: vec4f,
    @location(3) @interpolate(flat) color: vec4f,
    @location(4) @interpolate(flat) extra: vec4f,
  }

  const GLYPH_CELL = 1.25;

  @vertex fn shape(
    @builtin(vertex_index) i: u32,
    @location(0) box: vec4f, @location(1) kind: vec4f, @location(2) color: vec4f, @location(3) extra: vec4f,
  ) -> Shape {
    let corner = vec2f(f32(i & 1u), f32(i >> 1u)) * 2.0 - 1.0;
    let soft = select(0.0, kind.w, kind.y == 0.0 || kind.y == 4.0);
    // A shape that has shrunk to nothing must not divide by zero below.
    var half = max(box.zw, vec2f(1e-4));
    if (kind.y == 3.0) { half *= GLYPH_CELL; }
    var reach = half;
    if (kind.y == 2.0) { reach += extra.y; }
    if (kind.y != 1.0 && kind.y != 3.0) { reach += soft + 1.5 * view.size.y; }
    let p = corner * reach;
    let c = cos(kind.x);
    let s = sin(kind.x);
    let z = extra.w;
    let zoom = 1.0 + (view.camera.z - 1.0) * z;
    let world = (box.xy + vec2f(c * p.x - s * p.y, s * p.x + c * p.y)) * zoom + view.camera.xy * z;
    let rc = cos(view.camera.w * z);
    let rs = sin(view.camera.w * z);
    let turned = vec2f(rc * world.x - rs * world.y, rs * world.x + rc * world.y);
    return Shape(vec4f(turned.x * view.size.x, turned.y, 0.0, 1.0), p, half, kind, color, extra);
  }

  fn roundBox(p: vec2f, half: vec2f, r: f32) -> f32 {
    let q = abs(p) - half + r;
    return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - r;
  }

  @fragment fn paint(in: Shape) -> @location(0) vec4f {
    let px = view.size.y;
    var cover = 0.0;
    var shade = 1.0;
    let kind = in.kind.y;
    if (kind == 1.0) {
      let q = in.p / in.half;
      let k = max(0.0, 1.0 - dot(q, q));
      cover = k * k * k;
    } else if (kind == 2.0) {
      let ring = abs(length(in.p) - in.half.x) - in.extra.y * 0.5;
      cover = 1.0 - smoothstep(-px, px, ring);
      let turn = 6.2831853;
      let angle = atan2(in.p.x, in.p.y) - in.kind.z;
      let along = angle - floor(angle / turn) * turn;
      let edge = px / max(in.half.x, 0.001);
      cover *= 1.0 - smoothstep(in.kind.w - edge, in.kind.w + edge, along);
    } else if (kind == 3.0) {
      let grid = view.size.zw;
      let index = in.kind.z;
      let cell = vec2f(index % grid.x, floor(index / grid.x));
      let local = in.p / in.half * vec2f(0.5, -0.5) + 0.5;
      let soft = in.kind.w;
      var c = 0.0;
      for (var k = 0; k < 5; k++) {
        let off = select(vec2f(0.0), vec2f(cos(f32(k) * 1.5708), sin(f32(k) * 1.5708)) * soft * 0.06, k < 4);
        let at = clamp(local + off, vec2f(0.01), vec2f(0.99));
        c += textureSampleLevel(atlas, linear, (cell + at) / grid, 0.0).r;
      }
      c *= 0.2;
      // The atlas is magnified for a big word: sharpen its edge back to one pixel.
      let sharpen = mix(max(1.0, in.half.y * 2.0 / px / f32(textureDimensions(atlas).y) * grid.y), 1.0, min(1.0, soft * 4.0));
      cover = clamp((c - 0.5) * sharpen + 0.5, 0.0, 1.0) * step(0.004, c);
    } else {
      let w = max(px, in.kind.w);
      var d = roundBox(in.p, in.half, in.kind.z);
      if (kind == 4.0) {
        d = abs(d + in.extra.y * 0.5) - in.extra.y * 0.5;
      } else {
        shade = 1.0 + in.extra.y * in.p.y / in.half.y;
      }
      cover = 1.0 - smoothstep(-w, w, d);
    }
    let a = cover * in.color.a;
    return vec4f(in.color.rgb * shade * a, a * (1.0 - in.extra.x));
  }
`;

/** Trail: last tick's light, a little larger, moved along and fainter. */
export const TRAIL_WGSL = /* wgsl */ `
  ${FULLSCREEN}
  // keep, scale, x shift, aspect
  @group(0) @binding(0) var<uniform> motion: vec4f;
  @group(0) @binding(1) var last: texture_2d<f32>;
  @group(0) @binding(2) var linear: sampler;
  @fragment fn fade(in: Screen) -> @location(0) vec4f {
    let at = (in.uv - 0.5) / motion.y - vec2f(motion.z * 0.5 / motion.w, 0.0) + 0.5;
    // Light from outside the picture is dark, not the edge pixel dragged in.
    return textureSampleLevel(last, linear, at, 0.0) * motion.x * step(0.0, at.x) * step(at.x, 1.0);
  }
`;

export const BLOOM_WGSL = /* wgsl */ `
  ${FULLSCREEN}
  @group(0) @binding(0) var source: texture_2d<f32>;
  @group(0) @binding(1) var linear: sampler;
  fn four(uv: vec2f, reach: f32) -> vec3f {
    let d = reach / vec2f(textureDimensions(source));
    return (textureSampleLevel(source, linear, uv + d, 0.0).rgb + textureSampleLevel(source, linear, uv - d, 0.0).rgb
      + textureSampleLevel(source, linear, uv + vec2f(d.x, -d.y), 0.0).rgb + textureSampleLevel(source, linear, uv + vec2f(-d.x, d.y), 0.0).rgb) * 0.25;
  }
  // Only what is brighter than paper spills over.
  @fragment fn bright(in: Screen) -> @location(0) vec4f {
    let c = four(in.uv, 0.5);
    let l = max(c.r, max(c.g, c.b));
    return vec4f(min(c, vec3f(12.0)) * max(0.0, l - 0.6) / max(l, 0.001), 1.0);
  }
  @fragment fn down(in: Screen) -> @location(0) vec4f { return vec4f(four(in.uv, 1.0), 1.0); }
  @fragment fn up(in: Screen) -> @location(0) vec4f { return vec4f(four(in.uv, 0.75) * 0.8, 1.0); }
`;

/**
 * One shader, two outputs. SDR: sRGB, clipped at white. HDR (`hdr`): display-p3
 * for a canvas with extended tone mapping, where 1 is the white of the page.
 */
export const FINISH_WGSL = /* wgsl */ `
  ${FULLSCREEN}
  struct Finish {
    // exposure, bloom, trail gain, aspect
    light: vec4f,
    // weight of trail A, trail scale, trail x shift
    trail: vec4f,
  }
  @group(0) @binding(0) var<uniform> u: Finish;
  @group(0) @binding(1) var linear: sampler;
  @group(0) @binding(2) var picture: texture_2d<f32>;
  @group(0) @binding(3) var bloom: texture_2d<f32>;
  @group(0) @binding(4) var trailA: texture_2d<f32>;
  @group(0) @binding(5) var trailB: texture_2d<f32>;

  override hdr = false;
  const PEAK = ${HDR_PEAK.toFixed(2)};
  // Where the filmic curve puts scene white, and how steep it is there.
  const PAPER = 0.8037975;
  const SLOPE = 0.2118050;
  const TO_P3 = mat3x3f(0.8224621, 0.0331941, 0.0170827, 0.1775380, 0.9668058, 0.0723974, 0.0, 0.0, 0.9105199);

  // Highlights keep their hue on the way to white.
  fn filmic(x: vec3f) -> vec3f {
    return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
  }
  // What HDR adds: nothing up to scene white, then the curve goes on towards PEAK instead of bending to 1.
  fn headroom(x: vec3f) -> vec3f {
    let room = PEAK - PAPER;
    let onward = PAPER + room * (1.0 - exp(-SLOPE / room * max(x - 1.0, vec3f(0.0))));
    return select(vec3f(0.0), max(onward - filmic(x), vec3f(0.0)), x > vec3f(1.0));
  }

  @fragment fn finish(in: Screen) -> @location(0) vec4f {
    let p = in.uv - 0.5;
    let at = p / u.trail.y - vec2f(u.trail.z * 0.5 / u.light.w, 0.0) + 0.5;
    let trail = mix(textureSampleLevel(trailB, linear, at, 0.0).rgb, textureSampleLevel(trailA, linear, at, 0.0).rgb, u.trail.x);
    let scene = textureSampleLevel(picture, linear, in.uv, 0.0).rgb
      + textureSampleLevel(bloom, linear, in.uv, 0.0).rgb * u.light.y + trail * u.light.z;
    let vignette = 1.0 - 1.1 * dot(p, p);
    var color = filmic(scene * (u.light.x * vignette));
    // The exposure, which is what flashes, stays out of the headroom.
    if (hdr) { color = TO_P3 * min(color + headroom(scene * vignette), vec3f(PEAK)); }
    let srgb = select(1.055 * pow(color, vec3f(1.0 / 2.4)) - 0.055, color * 12.92, color <= vec3f(0.0031308));
    // A fixed dither (it never changes, so it costs a video nothing) hides banding in the dark.
    let grain = fract(52.9829189 * fract(dot(in.pos.xy, vec2f(0.06711056, 0.00583715)))) - 0.5;
    return vec4f(srgb + grain / select(255.0, 1023.0, hdr), 1.0);
  }
`;
