# Performance Budget & Auto-Degrade Order

## Bundle-size budget

Enforced by `scripts/check-release-dist.mjs` (part of `build:release`) against
`dist-budget.json`. Scoped to **`dist/assets/`** — the directory Vite's bundler
actually controls — not all of `dist/`:

| What's excluded | Why |
|---|---|
| `hyphon_native*`, `jc303*`, `rubberband.wasm`, `*.wav` (dist root), `dist/samples/` | Vendored native-build/audio artifacts copied from `public/`, outside Vite's bundling. Sample audio must live under `public/samples/`, never `public/assets/` (Vite's `assetsDir`): the gate fails on audio inside `dist/assets/` (#1622) |
| `dist/pyodide/` (~75 MB) | Vendored CPython/WASM runtime for the Pyodide oscillator engine; a fixed cost unrelated to app code splitting |
| any `*.wasm` inside `dist/assets/` (incl. `ort-wasm-simd-threaded.jsep-*.wasm`, ~24 MB) | Runtime-fetched by `onnxruntime-web` on first TTS use, or by the AssemblyScript oscillators — not part of what every visitor downloads on load |

| Budget | Value | Measured (2026-09-15) |
|---|---|---|
| Entry chunk (`dist/index.html`'s `<script type="module">`) | < 1.65 MB raw | ~1.50 MB |
| Any single image asset (png/jpg/gif/webp/avif, anywhere in `dist/`) | < 512 KB | 31.7 KB (`knob-bezel.webp`) |
| `dist/assets/` total, excluding `.wasm` | < 4.550 MB | 4.507 MB (2026-12-14; raised from 4.390 MB, see [BUILD_HEALTH](BUILD_HEALTH.md#2026-12-14-release-gate)) |

`build:release` fails with the offending asset(s) and sizes when a budget is
exceeded, plus the ten largest `dist/assets/` files for context.

### Compressed (wire-cost) budgets

Raw bytes are what a device must parse; **compressed bytes are what it
downloads**, and a bundle change that moves one without the other is not the
win it looks like. These rows gate on **brotli** and live under
`compressed` in `dist-budget.json`. They are per-chunk on purpose: once React
and ONNX Runtime are out of the entry, the next regression is not "the bundle
grew" but "the `vendor-onnx` chunk quietly became 4 MB", which a directory
total would absorb.

| Row | Budget | Measured (2026-09-22) |
|---|---|---|
| Entry chunk | < 262 KB br | 242.3 KB |
| `vendor-react` chunk | < 61 KB br | 56.7 KB |
| `vendor-onnx` chunk | < 108 KB br | 100.0 KB |
| Collab WebRTC chunk (lazy; loaded by SHARE or JOIN) | < 13.9 KB br | 13.1 KB (`openRoom`, 2026-12-25) |
| STAGE chunk (lazy; loaded by STAGE or Export Video) | < 25.6 KB br | 24.9 KB (`StageRoot`, 2026-12-28) |
| Largest worklet chunk | < 31 KB br | 28.5 KB (`rubberband-processor`) |
| `dist/assets/` total, excluding `.wasm` | < 990 KB br | 975.6 KB (2026-11-17, with session packs) |

Two structural gates ride alongside the sizes and have no number to tune:

- **`vendor-onnx` must not be reachable from the entry chunk by static
  import.** A single `import * as ort` anywhere undoes the deferral without
  changing any chunk's size, so size alone cannot catch it.
- **Every worklet chunk must be self-contained** — no runtime `import`/
  `export`. A worklet global scope has no module loader, so a split worklet
  throws at `addModule()` time in production only; dev serves the graph
  unbundled and never fails.

### Raising a budget

Budgets are version-controlled so that relaxing one is a reviewed diff rather
than a silent edit inside a script:

1. Open a PR whose only changes are `dist-budget.json` (plus `docs/**`, e.g.
   this page). Put the raise in **its own PR**, not in the feature or fix that
   needs it.
2. State in the PR description what grew and why the growth is justified.
3. Never raise a row to make an unrelated PR go green — if a change needs more
   bytes, that is the change's cost and belongs in its own review.

`scripts/check-budget-ratchet.mjs` (CI job `budget-ratchet`, local:
`pnpm run check:budget-ratchet`) enforces this on pull requests. It compares
`dist-budget.json` at the merge-base with `origin/<base>` against HEAD and
fails when any numeric row is raised, or removed (which un-budgets it), while
the PR also changes a path outside `dist-budget.json` and `docs/`. The failure
names the row, the old and new value, and the paths that tripped it. Lowering a
row and adding a new row never fail. The job needs full history
(`fetch-depth: 0`); on a pull request an unresolvable base is a failure, not a
skip. It only guards the numbers: edits to `_comment`, `_procedure` and
`assetsDirExcludeExtensions`, or to `check-release-dist.mjs` itself, are
review's job. To make the guard binding, mark `budget-ratchet` a required
status check — otherwise merging on a red or cancelled run bypasses it.

Values are set just above the measurement that introduced them, so the rows
**ratchet**: bank a real improvement by lowering the number rather than
leaving the slack behind.

### How the entry chunk got from 2.75 MB to ~1.5 MB

- `vite.config.ts` pins `react`/`react-dom`/`scheduler` to their own
  `vendor-react` chunk (long-term cache stability across deploys).
- `three`/`@react-three/*` were already isolated automatically — nothing
  outside `Studio3D.tsx` and `studio3d/` imports `three`, and `Studio3D` is the app's one
  `React.lazy()` split point.
- `onnxruntime-web` (`src/services/Supertonic.ts`,
  `src/engines/rubberband/alignment/ctcForcedAligner.ts`) now loads via a
  dynamic `import()` on first actual use instead of a static top-level
  import, so Rollup gives it its own async chunk (`ort.bundle.min-*.js`,
  ~575 KB) instead of folding it into the entry.
- The RBS import/export surface (`src/importers/rbs/**`, ~9K lines) is no
  longer statically imported from `useSongStorage.ts`; `exportRbsToFile()`
  dynamically imports it, and `RbsImportModal` (which does its own static
  import of the parser) is now behind `React.lazy()`.
- The AI-song importer is reachable only from `useAISongModal.ts`, so making
  `AISongModal` lazy already isolated it — no source change needed there.
- `xmExport.ts`/`xm_save_lib/**` (XM export) is now dynamically imported
  inside `handleExportXM()` instead of statically imported by
  `useSongHandlers.ts`.
- `CloudLibrary`, `AISongModal`, `RbsImportModal`, `ExportModal`,
  `VoiceEditor`, `ShortcutsHelp`, `MidiMapPanel`, `GamepadDebugger`, and the
  `?visual-review` dev view are all `React.lazy()` + `Suspense` in
  `src/App.tsx`, mounted only while their `isOpen`/toggle condition is true
  (matching the unmount-on-close pattern those components already used) so
  the dynamic `import()` fires on first open, not on app boot.

**Gap to the aspirational 900 KB entry target:** not closed. The remaining
~1.5 MB is core, always-visible sequencer/synth-panel UI and engine code
(`PhonemePainter`, `SamplerVoicePanel`, the `note-selector/Synth*Effects`
panels, `HardwareKnob`/`KnobGPUContext`, `Open303Manager`, etc.) — a long
tail of legitimately-core modules, not one droppable outlier. Closing the
rest of the gap needs component-level work (e.g. lazy-loading inactive
`note-selector` effect tabs), not another import-graph fix, and was left for
a follow-up.

### Graphics cost (`?perf=gfx`)

Add `?perf=gfx` to the URL to see what the canvases cost while you use the page:
animation-frame callbacks, WebGPU submits, WebGL draw calls and frame-callback
script time per second, and the p50 / p95 gap between animated frames. One row
per scene (`3d`, `playing`, `curve-editor`, `idle`) and quality level.
`__HYPHON_GFX_PERF__.report()` returns the rows, `.reset()` starts over. The probe
(`src/perf/gfxProbe.ts`, a lazy chunk) requests no frames itself.

The gap between frames cannot go below the display's refresh interval, so a fast
GPU reads the same on `high` and `low`; the difference shows once it misses frames.

What to expect: **0 submits per second** with the curve editor open and nothing
moving (`tests/gfx-perf.spec.ts`), and 0 draws in a still 3D Studio with reduced
motion or while it [stands back](#studio-yield).

<a id="studio-yield"></a>
### 3D Studio: when it stands back

The studio is a WebGL context beside the WebGPU device that renders audio, so it
animates only when the machine has nothing better to do (`studioFrameloop`,
`src/components/studio3d/studioProfile.ts`). It draws on demand instead:

| While | `auto`, `low` | `high` |
|---|---|---|
| audio work is on the GPU (`gpuDspActive()`), and 250 ms after | yes | yes |
| the transport plays | yes | no |
| reduced motion is on, or the tab is hidden | yes | yes |

On demand, the camera keys, a panel changing size and a window resize still draw.
The floating header, the stars and the mouse parallax stand still; the camera
stays where the pointer left it. The panels are DOM and keep updating. A studio
that stands back has no frame-rate monitor, so `auto` does not read its idle
frames as speed and step the resolution up.

WebGL draw calls per second from `?perf=gfx`, studio open, 1280 × 720, pointer at
rest (4-core cloud container, software WebGL, 2026-12-28). The DSP row submits an
empty block to the app's own gate every 200 ms.

| Scene | Before | After |
|---|---|---|
| `auto`, transport playing | 99 | **0** |
| `low`, transport playing | 61 | **0** |
| `high`, transport playing | 76 | 77 |
| `high`, playing, audio on the GPU | 69 | **0** |

The software renderer manages only a few frames a second here, so the draw rates
on a real GPU are far higher; the zeros are the result.

Audio underruns on the same container (`AudioContext.playbackStats`, headless,
default pattern playing). `pnpm run perf:stage` was clean: 0 in two 60 s windows
with STAGE closed and two with it open (Canvas2D scene, no WebGPU adapter). The
same method with the studio in STAGE's place:

| Studio open | Before | After |
|---|---|---|
| `auto`, 60 s windows | 0, 0 | 21, 0; repeated: 0, 2 |
| `high`, 60 s windows | not run | 1, 0 |
| `auto`, 8 fresh pages, 30 s open + 10 s reopen each (total) | 3 | 1 |

The burst of 21 did not recur and its cause is not known. A run on a real machine
is still owed.

<a id="stage"></a>
### STAGE: audio glitches, open and closed

The rule is that audio glitches do not rise while STAGE is open. `pnpm run perf:stage` measures it against
`pnpm run preview`: the default pattern plays, STAGE is closed and open for 60 s in turn, and Chrome's
`AudioContext.playbackStats` counts how often the audio device ran dry. Close everything else first; a
test run beside it gave up to 18 underruns a minute whether STAGE was open or not.

| Machine | STAGE | Minutes | Underruns | Page fps |
|---|---|---|---|---|
| 4-core cloud container, no GPU (2026-12-27) | closed | 3 | 0 | 60 |
| | open, `auto`: software adapter refused, Canvas2D scene | 3 | 0 | 53–60 |
| | closed | 1 | 0 | 60 |
| | open, `high`: WebGPU scene on the software adapter (worst case) | 1 | 0 | 37 |
| **Mid-range laptop with a GPU** | | | **not measured yet** | |

The container has no sound card, so its audio device is Chrome's silent one. The laptop row is still
owed: run the script on one and fill it in.

<a id="modulators"></a>
### Modulators: audio glitches with every source in use

`pnpm run perf:stage -- --modulators` adds 8 LFOs with 4 destinations each (18 synth parameters, 14 strip
settings) before the same measurement. On the 4-core container without a GPU, 2026-12-29, 40 s windows,
runs with and without in turn:

| Modulators | Seconds | Underruns |
|---|---|---|
| 8 × 4 | 320 | 0 |
| none | 320 | 16, one burst in one window with STAGE open |

An earlier build, whose moving dots repainted the synth panel on every frame (+8–10 % of a core on the main thread),
had 4 in 320 s against 0, with a stray dev server running beside both. The dots are layers of their own now and move 30 times a
second, for about 4 %. The audio thread's load does not measurably change (37–39 % either way). A run on a
real machine with a sound card is still owed.

<a id="stage-msaa"></a>
### STAGE: what 4× MSAA costs

Mean time of a 1280 × 720 frame from submit to done, one at a time, with every sample shaded
(`__HYPHON_STAGE__.frameMs` under `?e2e=1`; median of three runs of 12 frames, 180 BPM test song):

| Machine | Scene | 1 sample | 4 samples |
|---|---|---|---|
| 4-core cloud container, software adapter (2026-12-28) | Acid | 161 ms | 573 ms |
| | Panel | 229 ms | 1014 ms |
| | Words | 139 ms | 521 ms |
| **Mid-range laptop with a GPU** | | **not measured yet** | **not measured yet** |

The CPU pays for every sample, so the factor (3.6–4.4) is a worst case, and such an adapter never gets
MSAA: STAGE turns it on for **High** only after frames averaged under 3 ms, and off above 9 ms.

### ONNX Runtime loading

ONNX Runtime Web backs TTS, the neural vocoder and CTC forced alignment. Three
properties are enforced rather than assumed:

**It is never in the eager graph.** Every consumer reaches it through the
dynamic `import()` in `src/services/ortRuntime.ts`, so a visitor who never uses
TTS never downloads it. `check-release-dist.mjs` walks the static-import graph
from the entry chunk and fails if `vendor-onnx` appears in it.

**`ort.env` has exactly one writer.** `ort.env` is a process-wide singleton.
Supertonic, `HybridNeuralPipeline` and `CtcForcedAligner` each used to write it
from their own init path, so whichever initialised first silently decided
`wasmPaths` and `numThreads` for all three. `configureOrt()` in `ortRuntime.ts`
is now the only assignment in the tree, it is idempotent, and
`src/services/__tests__/ortRuntime.test.ts` guards both the runtime behaviour
and the source-level rule.

**The wasm binary is self-hosted, by not configuring it.** `wasmPaths` used to
point at jsDelivr, pinned to a hardcoded `1.23.2` while `package.json` declared
`^1.23.2` — a patch bump would have served newer JS against older binaries with
no error anywhere. The fix was not to repoint it but to **stop assigning it**:
Vite already emits ORT's binary as a build asset and rewrites the runtime's own
reference to it (`new URL("ort-wasm-simd-threaded.jsep-<hash>.wasm",
import.meta.url)` in the emitted chunk). That default beats anything we could
assign — it is self-hosted, content-hashed, resolves against the chunk's own URL
so it is correct under a subdirectory deploy, and comes from the same resolved
package as the JS that loads it, which makes version drift structurally
impossible. Assigning `wasmPaths` overrides all of it with an unhashed,
hand-built URL.

`check-release-dist.mjs` asserts the referenced binary was emitted and that no
CDN URL survives into the bundle.

> Which artifact ships is decided by the bundled ORT entry, not by us: the
> default entry resolves only the JSEP build (`ort-wasm-simd-threaded.jsep.wasm`,
> ~24 MB), which backs the WebGPU execution provider Supertonic asks for first
> and falls back to wasm. Only SIMD+threaded artifacts exist after ORT 1.19 —
> `ort-wasm.wasm` and `ort-wasm-simd.wasm` were dropped upstream.

> **Threads need cross-origin isolation.** `ortNumThreads()` returns 1 when
> `crossOriginIsolated` is false, because asking for more does not fail loudly —
> ORT just degrades to single-threaded. COOP/COEP are set for the Vite dev and
> preview servers in `vite.config.ts`; a production static host must send them
> too, or both ORT threading and `hyphon_native.wasm`'s pthreads are lost.

### Image assets

`src/components/assets/knob-bezel.png` (860 KB) and `public/osc/*.jpg`
(~2.6 MB total) were converted to WebP (`knob-bezel.webp` 31.7 KB;
`public/osc/*.webp` ~530 KB total) — visually lossless at their display
size.

The panel list is now honest (#1294): `cpp.webp` and `rust.webp` went with
their retired oscillator families, `dwgs.webp` was an orphan (all three are
back with real engines: #1664, #1665, #1666 — `dwgs.webp` restored byte for byte), and
`check-release-dist.mjs` fails the release if `dist/osc/` and
`OSCILLATOR_PANEL_IMAGES` disagree in either direction — so unreferenced
panel art cannot accumulate again.

### Source maps

`vite.config.ts`'s `build.sourcemap` already defaults to `false` (opt in via
`HYPHON_SOURCEMAP=1`/`'hidden'`) — no change needed for this pass.

---

Hyphon monitors per-worklet `process()` wall time on the audio rendering thread and
aggregates a **master budget** (% of each render quantum consumed across all
instrumented worklets). The quantum is whatever the live context reports — 128
frames by default, but `renderSizeHint` (Chrome 125+, HUD "Render size hint")
can change it, so the reporter measures `blockFrames` per `process()` call and
telemetry records `renderSizeHintRequested` vs the observed
`renderQuantumSize` / `baseLatencyMs`. Figures below quoted "per 128-frame
quantum" are for the default size only. When the budget exceeds **80%**, features are disabled in a
fixed order until headroom recovers below **60%** (hysteresis).

## Instrumented worklets

| Worklet ID   | Processor              | Telemetry key |
|--------------|------------------------|---------------|
| Sequencer clock | `clock-processor`   | `clock`       |
| TB-303       | `open303-processor`    | `open303`     |
| Rubber Band  | `RubberBandProcessor`  | `rubberband`  |
| Vocoder STFT | `vocoder-processor`    | `vocoder`     |
| Master loudness | `master-loudness-processor` | `masterLoudness` |

Metrics are throttled to the main thread at ~10 Hz via `MessagePort` (`worklet-perf`
messages). Underruns are counted when `process()` wall time exceeds the quantum
duration for a block.

## Master budget

```
masterBudgetPercent = min(100, Σ workletCpuPercent)
```

All worklets share the same audio rendering thread; their CPU costs add within each
quantum.

The sum is over **nodes**, not worklet kinds. `attachWorkletPerf` keys every node
separately (`rubberband`, `rubberband#1`, `rubberband#2`, …), so a 12-voice rubberband
pool contributes all twelve reports instead of whichever voice reported last. The
EngineHUD groups rows back by kind (`rubberband ×12`). A node's entry is dropped when
it detaches, or when it has not reported for 3 s (suspended context, torn-down node).

## Master loudness / true-peak limiter

`master-loudness-processor` runs the BS.1770-5 meters and the true-peak limiter for
the single stereo master pair (post-panner, pre-destination). Both detect
inter-sample peaks at 4× live. That interpolation filter is ~256 FIR taps per frame
and channel, and almost the whole cost of the stage.

The filter is skipped wherever it cannot matter (#1817). The interpolated magnitude
of a block never exceeds `min(max|x| · L1, sqrt(Σx²) · L2)` of the filter phases. If
that bound is not above the held peak (meter) or the gain target (limiter), the
result is the same without the filter. Readings and output are bit-identical to
always filtering (`truePeakSkip.test.ts`).

So the cost depends on the material. Limiter plus meter, per 128-frame quantum:

| Material | Cost against always filtering | At 0.35 ms (13 % of 2.67 ms) before |
|----------|-------------------------------|--------------------------------------|
| Worst case: every block needs the filter (steady -3 dBFS tone, loud noise) | 101–103 % | ~0.36 ms |
| Dense mix peaking at -6 to -1 dBFS | 25–30 % | ~0.1 ms |
| The same mix driven 4 dB over full scale | 58 % | ~0.2 ms |
| The same mix driven 12 dB over full scale | 90 % | ~0.3 ms |

**Budget for the worst case.** An audio thread that only just copes with typical
material drops out when somebody holds a loud note. The perf tier
(`src/audio/loudness/__tests__/exportLoudness.perf.test.ts`) times both ends, and
enforces a **0.5 ms functional ceiling** on each and a **median-vs-baseline
regression** policy on the worst case (see [Test tiers](#test-tiers) below).

The percentages were measured old against new, interleaved, in Node on one machine.
The 0.35 ms is the committed CI baseline; the last column scales it.

If the worst case ever needs reclaiming, the DSP could move to a
SharedArrayBuffer-backed worker. That is deliberately **deferred**: a single stereo
pair does not justify the lock-free ring buffers, and the COOP/COEP-safe,
zero-network posture is easier to keep inside one worklet.

Bypassing the limiter (`enabled: false`) makes the stage a near-free pass-through,
but the meters stop as well.

<a id="singing-voice-fx"></a>
## Singing-voice FX (Rubber Band worklet)

The singing-voice FX chain runs natively: `rb_fx_*` in `public/rubberband.wasm`,
from `emscripten/rubberband_fx.cpp`. `RubberBandProcessor.process()` only schedules
it. The TS modules in `src/audio-worklets/rubberband/` are the test oracle and the
fallback. If the worklet falls back without being asked, it reports a `vocal-fx`
degradation, which appears in the Engine HUD **Subsystems** row as `ts-fallback`
with the reason. `?vocalFx=ts` pins the TS chain on purpose and raises no
degradation.

Perf tier: `src/__tests__/vocalFx.perf.test.ts`, 48 kHz, representative FX-on vocal
(`FX_ON_BLOCK`: tone filter, syllable filter, gate, spectral comp + pan spread,
chorus, sub harmonics, duck).

| Case | TS (JIT-warm) | Native | Gate |
|------|---------------|--------|------|
| Post-retrieve chain, 128-frame quantum | ~0.040 ms | ~0.024 ms (**~1.7×**) | 0.5 ms ceiling; native median ≤ baseline × 1.25 (native/TS ratio logged, not gated) |
| Freeze granulator, 1024-frame feed | ~0.11 ms | ~0.08 ms (**~1.4×**) | native median ≤ baseline × 1.25 (native/TS ratio logged, not gated) |

Neither the quantum case nor the freeze-granulator case gates on native < TS: two implementations racing on a shared CI runner is not a regression signal (it failed at 0.01652 vs 0.01570 ms on #1548 while the budget passed), so the absolute ceiling and the 1.25× baseline ratio are the gate and the native/TS speedup is only logged.

Figures are medians from a local Linux run (emcc 6.0.3, Node 24). Re-baseline
`src/test/perf-baselines/vocalFx.native.*.json` from the first CI `perf-summary.json`.
Even the TS chain is under 2 % of the 2.67 ms quantum in a warm microbenchmark. The
bigger audio-thread win is the tail: the TS spectral stage allocates per sample, and
its p95 reached 0.25 ms in one run, while native p95 stayed near 0.03 ms. The
regression gate covers the native path only, because it is the default.

## Glitch detection

The HUD / session report also tracks:

1. **AudioContext state** — non-`running` transitions (interruptions)
2. **Output latency spikes** — jumps ≥ 20 ms between polls
3. **Artifact detector** — `artifact-detected` and elevated `artifactRate` from
   `artifact-detector-processor` (when wired)

## Live high-fid 303 voice gate (Phase-L1)

The `live-highfid` voice runs the diode-ladder DSP inside `open303-processor`.
It carries its **own** gate, separate from the master ladder below: the master
ladder sheds global features when the *sum* of worklets overruns, while this
gate sheds a single voice that is individually too expensive.

| Signal | Default | Action |
|--------|---------|--------|
| Rolling CPU (EMA) ≥ 60 % of the quantum for 24 consecutive blocks | ~64 ms @ 48 kHz | Fall back to Stock Open303 |
| ≥ 8 blocks over 100 % of the quantum inside a 200-block window | — | Fall back to Stock Open303 |
| First 32 blocks after activation | — | Ignored (JIT / cache warm-up) |

The gate trips once per session and posts `live-highfid-degraded` to the main
thread, which records `liveHighFid*` telemetry, raises a degradation banner, and
shows `stock (degraded)` in the Engine HUD's **Live 303 path** section.
Implementation: `src/audio-worklets/liveHighFid303.ts`; details in
[303-realtime-highfid.md](audio-engine/303-realtime-highfid.md).

Stock voices never enter this path — the WASM instance is created lazily on
first selection of the live voice.

## Auto-degrade order

Applied **one step at a time** when `masterBudgetPercent ≥ 80`. Recovered **one step
at a time** (reverse order) when `masterBudgetPercent ≤ 60`.

| Step | ID                  | Action                                      | Rationale                          |
|------|---------------------|---------------------------------------------|------------------------------------|
| 1    | `spectral-pan`      | `spectralPanDepth × 0` (global multiplier)  | Main-thread-adjacent, high STFT cost |
| 2    | `granular-quality`  | Rubber Band `setStretchProfile: fast`         | Largest sustained worklet savings  |
| 3    | `vocoder-stft`      | Vocoder bypass (`setPerfBypass`)            | STFT overlap-add is expensive      |
| 4    | `webgpu-knobs`      | Dispatch `hyphon-perf-degrade` → CSS knobs  | GPU scope still runs on rAF thread |

Implementation: `src/utils/performanceBudget.ts` (`DEGRADE_ORDER`).

## HUD & export

- Toggle HUD: **Ctrl+Shift+E** or `?hud=1`
- **Download Report** / **Copy JSON** include `runtime` block (budget, underruns,
  glitches, per-worklet CPU, offline 303 oversample/threads/latency)
- Dev console: `window.__devtools.exportEngineReport()` when `?devtools` or dev build

## Offline 303 rendering (does not affect audio-thread budget)

Heavy offline jobs (freeze, export, multisample, 4× oversampled 303, and
high-fid CPU/GPU authenticity tiers) run on a **worker pool** /
`WebGpu303Engine` (`src/audio/OfflineRenderer.ts`). Telemetry fields:

| Field | Meaning |
|-------|---------|
| `offlineRenderOversample` | Last render factor (`1` / `2` / `4`) |
| `offlineRenderThreadCount` | Worker / OpenMP thread hint used |
| `offlineRenderLatencyMs` | Wall-clock latency of last offline render |
| `gpuRenderLatencyMs` / `gpuReadbackBytes` / `gpuUsedGpu` | GPU high-fid path (Phase-3) |
| `gpuFallbackReason` | Why GPU fell back to `highfid-cpu` (null if GPU used) |

These are shown in Engine HUD under **Offline 303**. They never feed
`masterBudgetPercent` — only AudioWorklet `process()` cost does. The live
diode-ladder voice *does* feed it: it renders inside `open303-processor` and is
reported under the `open303` worklet key, plus its own `liveHighFid*` fields.

See [OFFLINE_303_OVERSAMPLE.md](audio-engine/OFFLINE_303_OVERSAMPLE.md),
[303-gpu-highfid.md](audio-engine/303-gpu-highfid.md) and
[303-realtime-highfid.md](audio-engine/303-realtime-highfid.md).

## Synthetic stress test

`src/__tests__/workletPerf.test.ts` drives `WorkletPerfReporter` with an artificial
slow `process()` loop and asserts the underrun counter increments.

## React render budget (UI thread)

Unlike the audio-thread budgets above, this section tracks **main-thread React
re-render fan-out** — how many times the app's top-level UI regions
(`TransportHeader`, `BottomBar`, `RackNode`, `SequencerNode`, `KeyboardNode`) get
called by React while the user edits a pattern.

### Why this exists

`useAppState()` (`src/hooks/useAppState.tsx`) composes ~25 sub-hooks into one
~835-line hook and returns a single flat object, which `AppStateContext`
(`src/contexts/AppStateContext.tsx`) hands to `React.createContext` unmemoized.
Because that object is a fresh reference on every render of `AppStateProvider`,
**every** component that reads anything off `useAppStateContext()` re-renders on
**every** state change anywhere in the app — a knob turn, a step toggle, a
transport tick — regardless of which field it actually reads.

`useAppState.tsx`'s module doc and the stores under `src/stores/` (e.g.
`uiModalsStore.ts`) describe the fix: split the mega-context's surface into
external `useSyncExternalStore`-backed slice stores (the same pattern already
used for `automationStore`, `midiMapStore`, `transportSyncStore`, etc.) that
components can subscribe to directly, bypassing the shared context entirely for
the fields they need.

### Baseline: full 32-step edit pass

`src/__tests__/appRenderBudget.test.tsx` mounts the real `<App/>` and performs
32 sequential `handleStepToggle` calls — one full pass over a track's steps,
each its own commit (not batched together), matching a real step edit, a MIDI
event, or a recorded step. Each region is `React.memo(fn)`; the test patches
`.type` on that same singleton object so the real render function still runs
— subject to memo's prop-equality bailout and the region's own
`useAppStateContext()`/store subscriptions — with only the call itself also
counted. (An earlier version of this test replaced each region with a stub
component instead; that measured whether `App` re-renders and passes a new
element, not whether the real region actually re-renders, so a future fix
that stopped `App`'s cascade without also fixing a region's own context
subscription could have passed unnoticed. Patching `.type` avoids that gap.)

| Metric | Value |
|--------|-------|
| Regions instrumented | `TransportHeader`, `RackNode`, `SequencerNode`, `KeyboardNode`, `BottomBar` (5) |
| Edits per pass | 32 (one per sequencer step) |
| **Measured baseline (this PR)** | **128 renders**: `TransportHeader`, `RackNode`, `SequencerNode`, `BottomBar` re-render on all 32 edits (4 × 32 = 128); `KeyboardNode` renders **0** times |
| Enforced budget | ≤ 145 renders (small headroom over the measured baseline) |

`KeyboardNode` already sits at 0 because it takes its props from `App`
instead of reading `useAppStateContext()` itself, and none of those props
(`selectedTrack`, the keyboard/drum-pad handlers) change for a step edit —
`React.memo`'s prop-equality bailout does the rest. It's a preview of what
the other four regions look like once they've made the same move: they still
read the shared context directly and re-render on every edit regardless of
whether they use `pattern`. This is **today's starting point, not a
target**: the budget exists so a future change can't make fan-out *worse*
without failing CI, while each migration phase below should drive the
measured number down toward `KeyboardNode`'s 0.

`src/stores/uiModalsStore.ts` and `src/stores/transportMixStore.ts` are the
first slices moved off the mega-context (the `is3DMode` flag, and transport/mix
state like `tempo` and `masterVolume`, which components can read directly via
their respective stores instead of `useAppStateContext()`).
`src/__tests__/uiModalsStore.renderIsolation.test.tsx` and
`src/__tests__/transportMixStore.renderIsolation.test.tsx` lock in that these
slices are fully isolated: a component subscribed only to the store does not
re-render on a pattern edit. `TransportHeader`/`BottomBar`/`RackNode` don't
reach 0 in the 32-step budget yet because they still read most of their other
fields off the shared context — that requires the regions themselves to be
migrated off the mega-context one by one, along with the remaining phase stores
(sampler banks, pattern edit, instrument state, session/song) described in
`useAppState.tsx`'s module doc, each landing as its own PR.

### Test tier note

`appRenderBudget.test.tsx` and `uiModalsStore.renderIsolation.test.tsx` live in
the **unit** tier (`test:unit`), not `test:perf`: mounting `<AppStateProvider>`
pulls in `useAudioEngine`, which imports real `.wasm?init` modules that only the
unit tier's Vite config stubs out (`vitest.unit.config.ts`'s
`wasm-stub-resolve` plugin). Render-count assertions are deterministic (no
wall-clock sampling needed), so the unit tier is the right home for them
regardless.

**Rule: the perf tier does not stub WASM, it builds it.** Two perf files need
the real AssemblyScript modules: `src/__tests__/audioExport.perf.test.ts`
(through `src/utils/audioExport.ts` → `audioExport.wasm?init`) and
`src/__tests__/useAudioEngine.perf.test.tsx` (through `useAudioEngine` →
`src/utils/trackFreezer.ts` → `trackFreezer.wasm?init`). `src/wasm/` is
gitignored build output. So `.github/workflows/test-perf.yml` runs the five
AssemblyScript builds (`build:wasm:oscillators`, `:freezer`, `:fft`,
`:audioexport`, `:xmexport`) before `pnpm run test:perf`. It does not run
`build:wasm`, because that also pulls in Rust and Emscripten, which no perf test
touches. Without that step both files fail to resolve their `.wasm?init`
import, which is why the nightly job was red 48/48 until 2026-09-28. Do not add
the unit tier's WASM stub to `vitest.perf.config.ts`: a stubbed module would
time a no-op. Locally, run the same five builds before `pnpm run test:perf`.
(`exportLoudness.perf.test.ts` is pure TypeScript, and
`wasmMigration.bench.test.ts` benchmarks JS `*Sim` stand-ins. Neither loads
WASM, despite what this note used to say.)

## Test tiers

Hyphon splits Vitest into tiers so PR gates stay fast and deterministic while
heavier checks run in follow-up jobs.

| Tier | Command | What it covers |
|------|---------|----------------|
| **Unit** | `pnpm run test:unit` | Pure logic, DOM with mocks, strict fetch guard (no real HTTP) |
| **Integration** | `pnpm run test:integration` | Generated WASM/emcc glue, baseline WAV fixtures, Python 303 metrics |
| **Perf** | `pnpm run test:perf` | Wall-clock benchmarks — warm-up, median samples, baseline regression |
| **Native** | `pnpm run test:native` | Host C++ 303 LEVEL sweep (`emscripten/tests/`) |
| **E2E** | `pnpm run test:e2e` | Playwright browser behaviour |

### Functional invariants vs environment-sensitive benchmarks

| Category | Examples | Gate |
|----------|----------|------|
| **Functional invariants** | LUFS parity ±0.1 LU, non-finite sample checks, authenticity thresholds | `test:unit` / `test:integration` |
| **Environment-sensitive benchmarks** | Master loudness quantum median, WASM migration speedup ratios, offline `latencyMs` ceilings | `test:perf` / scheduled `test-perf.yml` |
| **Native host** | TB-303 LEVEL sweep across realtime voices | `test:native` |

### Perf policy (`test:perf`)

- **Warm-up:** 200 iterations (master loudness) / 10 (WASM migration benches)
- **Samples:** 7–11 timed runs; report **median** and p95
- **Regression:** `median <= baseline.medianMs * 1.25` when a baseline JSON exists under `src/test/perf-baselines/`
- **Isolation:** single fork, `fileParallelism: false`
- **Artifacts:** `perf-summary.json` uploaded from scheduled / `perf`-labeled PR workflows
