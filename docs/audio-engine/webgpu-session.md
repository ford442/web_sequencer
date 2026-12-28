# WebGPU session probe

One session probe owns **one** `GPUAdapter` and **one** `GPUDevice` for every subsystem that wants WebGPU: oscillator voices, compute (`WebGpuBackend`), HUD viz (scope, knobs, curve editor), offline gpu-highfid 303, and future gpu-chores ([#1105](https://github.com/ford442/web_sequencer/issues/1105)).

API: `probeWebGPU()` / `getLastWebGpuProbe()` in [`src/engines/backends/webgpuProbe.ts`](../../src/engines/backends/webgpuProbe.ts).

## Voices vs GPU surfaces

- **Voices** still degrade through `BackendRegistry`: WebGPU → AS WASM → Rust WASM → WAV PCM → JS. A failed probe sets the WebGPU oscillator to unsupported; audio keeps running.
- **GPU HUD / viz / chores** **hard-fail**. The Engine HUD WebGPU session panel shows **WebGPU unavailable** plus `reason` / browser / adapter. Copy JSON / Download Report includes `runtime.webgpuProbe` (browser, reason, adapter — no live `GPUDevice`, no raw user-agent string).
- After a failed probe, callers **must not** call `requestAdapter` / `requestDevice` themselves. #1105 meters/viz must import the probe and skip GPU work when `!ok`; a later device (recovery, power-preference swap) reaches them as a `restored` event.

## Device lifecycle (#1345 Phase 0)

| Concern | Where | Rule |
|---------|-------|------|
| Adapter | `src/webgpu/powerPreference.ts` | `requestAdapter({ powerPreference })`, default `high-performance`; Engine HUD → *GPU power* persists the choice and *Apply* swaps the device. A `null` adapter for the hint retries once with no options. |
| Device | `src/webgpu/deviceRequirements.ts` | `requestDevice()` gets a label, `timestamp-query` only when the adapter has it, and `requiredLimits` for what the compute paths bind, clamped to the adapter. Consumers size work from `device.limits` (`maxComputeElements`), never from the constants alone. |
| Errors | `webgpuProbe.ts` | `uncapturederror` on the shared device → `engineTelemetry.recordWebGpuError` (HUD *Uncaptured errors*, engine report `runtime.webgpuDevice`). |
| Loss | `onWebGpuDeviceChange(cb)` | Listeners hear `lost`, then — unless the reason was a plain `destroy()` — the probe runs **once** more and they hear `restored` (rebuild on `probe.device`) or `unavailable` (fall back). More than 3 automatic recoveries in 60 s disables WebGPU for the session. |
| Swap on purpose | `restartWebGpuDevice(reason)` | Destroys the device and drives the same `lost` → `restored` path (power-preference change; `window.__HYPHON_E2E__.loseWebGpuDevice()` under `?e2e=1`). |
| Canvases | `src/webgpu/configureCanvas.ts` | `configureCanvas(canvas, { device, alphaMode, colorSpace, toneMapping })` — CSS box × `canvasPixelRatio()` backing store, `premultiplied` + `srgb` + `standard` by default; `syncCanvasSize` resizes *and* reconfigures. `toneMapping` on the result is what `getConfiguration()` confirmed, so check it after asking for `extended`. Live STAGE is the one HDR canvas ([stage.md](../stage.md#hdr-and-edge-quality)). The HUD lists the set-ups in use. |
| Canvas lifecycle | `src/webgpu/gpuCanvasSession.ts` | `startGpuCanvasSession(canvas, { create })`: probe, configure, tear down on loss, call `create` again on the restored device. `create` is async: it compiles with `createRenderPipelineAsync`, and the consumer stays on Canvas2D until it resolves; a build whose device was lost meanwhile is disposed. Scope, curve editor and piano roll use it; knobs keep their scheduler but listen to the same events. |

Every consumer that holds GPU objects subscribes: knobs, scope, curve editor,
piano roll, `WebGpuBackend`, `WebGpuOscillator`, `WebGpu303Engine`. None of
them may call `device.destroy()` on the shared device — releasing a consumer
drops its references only.

## Graphics quality and pixel ratio (#1795)

One setting, `auto | high | low`, in `src/webgpu/graphicsQuality.ts`: stored next
to the GPU power preference, chosen under Engine HUD → *Graphics quality*, applied
at once.

| | 3D Studio (`src/components/studio3d/studioProfile.ts`) | 2D-page canvases |
|---|---|---|
| `auto` (default) | starts in the middle of 0.75–2 canvas pixels per CSS pixel, moves in steps of 0.25 with the frame rate; a step up that was too slow is not tried again. No shadow map | display ratio |
| `high` | display ratio, at most 2; shadow map | display ratio |
| `low` | at most 1; no shadow map, no antialiasing, fewer stars | display ratio, at most 1.5 |

The 3D Studio's WebGL context is made with the stored GPU power preference. That and antialiasing are
fixed for the life of a context, so changing either makes a new one at once, without *Apply*.

`prefers-reduced-motion` holds on every level: the 3D scene draws on demand
(`frameloop="demand"`, as in a hidden tab), without floating, twinkling or mouse
parallax.

- **Ratio.** Size a canvas with `canvasPixelRatio()` and redraw it from
  `subscribeDevicePixelRatio()` (`src/webgpu/devicePixelRatio.ts`). A
  `(resolution: Ndppx)` query only fires when the ratio enters or leaves N, so the
  helper arms a new query after each change; do not call `matchMedia` for this
  yourself.
- **Canvas2D that redraws on request**: `startCanvasRedraw()`
  (`src/webgpu/canvasRedraw.ts`): one draw per frame, whole-pixel backing size.
- **A canvas has one context type for good.** Once it has given out a `2d`
  context, `getContext('webgpu')` is `null`. GPU knobs therefore draw on a second
  canvas laid over the Canvas2D one (`src/components/knobGpu/knobSurface.ts`),
  which is hidden, not removed, and takes over again when the device is lost.
- **No frame loops for still pictures.** Knobs, curve editor and roll submit when
  something they show changed. `?perf=gfx` counts it
  ([PERFORMANCE_BUDGET.md](../PERFORMANCE_BUDGET.md#graphics-cost-perfgfx)).

## WebGL viz is deferred

Do **not** add a WebGL scope, meter, or knob path “because WebGPU died.” That would hide Chrome vs Edge `requestAdapter` failures. CSS knob fallback (not GL) may remain. Oscilloscope stays an empty WebGPU canvas; the loud signal is the HUD.

WebGL scopes/meters are explicitly out of scope for this phase and for #1105.
