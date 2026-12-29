# STAGE and the video export

**STAGE** (toolbar) shows the song as a full-screen scene. **Export Video** (bottom bar, or STAGE's
controls) writes the same scene to an MP4 with the offline master as its sound. Both only read the
song; nothing in `src/stage/` writes to a project store.

## How it fits together

```
app state ─ stageSong.ts ─ buildStageTimeline ─┬─ live:   liveClock ─ liveStage ─┬─ WebGPU renderer
                           (timeline.ts)       │                                └─ Canvas2D renderer
                                               └─ export: exportVideo ─ WebGPU renderer ─ VideoEncoder ─ mp4.ts
                                                          offline master ─ AudioEncoder ──────────────┘
```

- **Timeline** (`timeline.ts`). A pure function: song → notes, accents, slides, drum hits, lane values,
  words and sections, in seconds on the straight grid of the offline renders. It reads no store, clock
  or `Math.random`; scenes take their randomness from `stageRandom(timeline, …)`, which is seeded.
  Pattern mode is one looped clip per track (`patternAsSong`), so there is a single path.
  It carries the song's tempo map, so steps, bars and BPM follow every change (`secondsAt`, `stepAt`, `bpmAt`;
  [arrangement.md](arrangement.md)). "Bars" in the export are the bars of the arrangement's ruler.
- **Scenes** (`scenes/`). `scene(timeline, time, size) → shapes`. **Panel** is the chassis with its
  knobs, pads and step lights; **Acid** the 303 lines as ribbons that bend on slides; **Words** the
  lyrics, one phoneme behind every letter (`words.ts`).
- **Renderer** (`gpu/stageRenderer.ts`). Instanced shapes, a feedback buffer, bloom, all WGSL on the
  shared device. The feedback is rebuilt from the timeline for a frame out of order, so a frame does not
  depend on what was drawn before it. `canvas2d.ts` draws the same shapes without WebGPU.
- **Live clock** (`liveClock.ts`). The step handler publishes each step with the audio time it sounds
  at (`transportPlayhead`); with the output clock and the swing this gives the moment being heard.

## Audio wins

STAGE goes without when the machine is short of time (`liveStage.ts`):

- No frame is submitted while audio DSP is on the GPU, or was in the last 250 ms. WebGPU gives a device
  one queue, so DSP goes through `submitDsp` (`src/webgpu/gpuDspGate.ts`) and STAGE asks
  `gpuDspActive()` first. After a second of continuous DSP it paints the Canvas2D scene instead.
  **New DSP code must submit through `submitDsp`.**
- Never more than one frame is on the GPU, and after a slow one the page gets as long as it took.
- Main-thread time is capped at a fifth.
- `auto` lowers the pixel ratio when frames are slow. If they stay hopeless at the lowest, or the
  adapter is a software one, STAGE leaves the GPU and paints the simple scene, and says so. Graphics
  quality **High** uses the GPU regardless.

The export waits for DSP in the same way and keeps one frame in flight, so the page and **Cancel** stay
responsive.

## HDR and edge quality

`stageOutput.ts` decides both, without a GPU, so the rules are unit-tested.

| | Canvas | When |
|---|---|---|
| SDR | preferred 8-bit format, `srgb`, `standard` | everywhere else; the video export and the Canvas2D scene always |
| HDR | `rgba16float`, `display-p3`, `extended` | `(dynamic-range: high)` matches for STAGE's window, quality is not **Low**, **CALM** is off, and `getConfiguration()` confirms `extended` |

- **One finish shader, two outputs** (`FINISH_WGSL`, pipeline constant `hdr`). Up to scene white the HDR
  picture has the same light as the SDR one; above it, the curve goes on instead of bending to 1. 1.0 is
  the white of the page. The colours are converted from sRGB to P3, not stretched to fill it.
- **Limits.** No channel passes `HDR_PEAK` (`flashLimit.ts`): 4 × SDR white. The exposure, which is what
  a flash changes, stays out of the added range, so a flash is no larger a change of light than in SDR.
- **Switching** (another screen, quality, CALM) reconfigures the canvas and draws in the same task. The
  HDR pipeline compiles when first needed; the way back to SDR never waits.
- **4× MSAA** on the shapes, on **High** only. It starts after frames averaged under 3 ms, stops when they
  average over 9 ms, and is not tried again until the size or quality changes. Each sample is shaded:
  shape edges are drawn in the fragment shader, so MSAA alone would leave them as they are. By the
  shader's coverage formula a drifting line up to 1 px wide varies in brightness by 15–33 % without
  it and 1–9 % with it. The extra target takes 32 bytes a pixel (about 265 MB at 3840 × 2160). Cost:
  [PERFORMANCE_BUDGET.md](PERFORMANCE_BUDGET.md#stage-msaa).

The Engine HUD lists format, colour space and tone mapping of every WebGPU canvas under *Power*.

## Leaving, second screen, resources

Escape always leaves, also when the browser takes it to end full screen. With a second screen and the
window-management permission, STAGE opens a window there; otherwise it is full screen here. Every
buffer and texture is made through `gpu/resourceScope.ts`, which counts them: the count is 0 after
leaving, after a cancelled export and after a failed start (`stageRenderer.test.ts`,
`tests/stage.spec.ts`).

## Export

Frame *i* is the scene at (*i* + ½) / fps. The master chain looks ahead and so puts the sound out about
12 ms late; `masterDelay.ts` measures that against the dry sum and it is taken out, as is the encoder's
own delay. Codecs are asked for with `isConfigSupported`: H.264 then VP9, AAC then Opus. The container
is written by `mp4.ts` ([ADR 0003](adr/0003-video-muxer.md)). Without `VideoEncoder` the panel
gives the reason and has no export button; without WebGPU the frames come from the Canvas2D scene. A
GPU reset during an export ends it with a message, so a file never mixes two adapters.

## Flashes and motion

A scene-wide change of light can only come from `flashLimit.ts`: at most three in any second, chosen
from the whole song, so a clip from bar 20 flashes where the full song does, and with the end counted as
next to the start, because patterns loop. Live, a guard on what was really shown also covers jumps and
quick restarts. **FLASHES** turns them off.
**CALM**, the default with `prefers-reduced-motion`, has no flashes, camera moves or long trails. The
E2E test counts flashes in rendered frames by the WCAG 2.3.1 definition, and in HDR frames also bright
changes with a contrast of 1/17 or more; this is not a certification
such as a Harding test.

## Tests

`src/stage/__tests__/` and `tests/stage.spec.ts`: equal frame hashes in two runs and in any order;
flash and click within a frame over three minutes at 60 fps; the flash count; resources after leaving
and cancelling. `?e2e=1` adds the hook they use (`e2eHook.ts`). Audio glitches with STAGE open and
closed: `pnpm run perf:stage`, numbers in [PERFORMANCE_BUDGET.md](PERFORMANCE_BUDGET.md#stage).
