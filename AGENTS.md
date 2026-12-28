# AGENTS.md

> **Quick Navigation:** For an index of all root documentation files and subsystem docs, see [DOCS.md](DOCS.md).

## Project Overview

**Hyphon** is a browser-based Digital Audio Workstation (DAW) inspired by the Korg Electribe EA-1/ER-1. It features a 32-step sequencer with dual synthesizers, a drum machine, an 8-bank sampler with TTS voice synthesis, a TB-303 clone bass synthesizer, and a hardware-style interface.

### Key Features
- **Dual synthesizers** (Lead & Bass / Part A & Part B) with ADSR, filters, delay, and multiple waveform engines
- **TB-303 engines** with per-voice `model303` voice selection (growing catalog) and legacy `engine303` family switching (`open303` or authentic `jc303`) plus Prophecy formant waveforms
- **Macro engine family** (`macro-*`, 24 models from the Mutable Instruments Plaits DSP, MIT) on SYNTH A / B — 8-voice polyphony, presets, offline render — see [docs/audio-engine/macro-voices.md](docs/audio-engine/macro-voices.md)
- **Drum machine** (Kick, Snare, Open/Closed Hi-Hats)
- **Sampler with 8 independent banks** and Supertonic TTS integration
- **Real-time voice designer** with GPU-accelerated DSP (sharpen, echo, tremolo, jitter, geometric transforms)
- **Harmonizer** for layered vocal harmonies
- **Song mode** for pattern arrangement across 8 pattern slots per track
- **Piano roll** (lazy, WebGPU with Canvas2D fallback) over the melodic tracks' steps, and a per-track **note FX chain** (arp / ratchet / chord / euclid / humanize) that plays identically live and offline — see [docs/piano-roll.md](docs/piano-roll.md), [docs/note-fx.md](docs/note-fx.md)
- **3D studio visualization** (React Three Fiber), toggleable from the UI
- **Cloud storage** integration for songs, patterns, banks, and samples
- **AI song generation** modal and **RBS (Rubberband/RBS) import** modal
- **Gamepad support** with a live debugger
- **XM module export** and **WAV audio export**
- **Master effects**: reverb (room/plate/hall), saturation, volume, global pan

---

## Technology Stack

### Frontend
| Technology | Version | Purpose |
|------------|---------|---------|
| React | ^19.2.0 | UI Framework |
| React DOM | ^19.2.0 | Rendering |
| TypeScript | ~5.9.3 | Language |
| Vite | ^8.3.4 (Rolldown) | Build Tool & Dev Server |
| Tailwind CSS | ^3.4.6 | Styling |
| React Three Fiber | ^9.5.0 | 3D Graphics |
| Three.js | ^0.182.0 | 3D Engine |
| ONNX Runtime Web | ^1.23.2 | TTS Inference |

### Vite Plugins
- `@vitejs/plugin-react` — React Fast Refresh
- WASM: Vite's native `*.wasm?init` / `?url` imports; top-level await is native at Vite 8's default build target (no wasm/TLA plugins)

### Audio Architecture (Multi-Engine "Four Worlds")
| Engine | Language | Build Output | Purpose |
|--------|----------|--------------|---------|
| AssemblyScript | TypeScript-like | `src/wasm/*.wasm` | Oscillators (the one WASM wavetable engine — see `docs/wasm/BUILD_NOTES.md#basic-wave-engines`), track freezer, FFT, audio export, XM export |
| Emscripten | C++ | `public/hyphon_native{,.st}.{js,wasm}` | Open303 + JC303 dual-engine wrappers, HighFid303, Prophecy formant engine, analog drum kit, macro (Plaits) voices (pthread + single-threaded profiles) |
| WebGPU | WGSL/TypeScript | Runtime | GPU-accelerated DSP (voice designer, scope) |
| Web Audio | TypeScript | Native | Primary audio graph, scheduling, effects |

#### Emscripten dual-303 + Prophecy internals (`hyphon_native.wasm`)
- **Wrappers compiled together**: `emscripten/open303_wrapper.cpp`, `emscripten/jc303_wrapper.cpp`, `emscripten/prophecy_wrapper.cpp`, `emscripten/drumkit_wrapper.cpp`, `emscripten/macro_wrapper.cpp` (see `emscripten/build.sh`)
- **Shared voice core**: every wrapper sits on `emscripten/core/voice.h` + `voice_exports.h` — O(1) handle slots, one owned output buffer, and a sample-accurate event API (`*_push_event` / `*_render`) next to the immediate one. The export list lives only in `emscripten/wasm_export_manifest.json` (`build.sh` reads it; `pnpm run gen:native-types` derives `src/shared/rt/hyphonNativeExports.ts` from it). The 303 / Prophecy / drum worklets extend `NativeVoiceProcessor` and push every note, trigger and param as an event on its own frame. The event record itself is generated from `emscripten/core/event_schema.json` into `event_layout.h` and `src/shared/rt/eventLayout.ts`, and drum hits, Prophecy notes / params, 303 notes / params and master PCF automation travel as records over the control plane (`EventBus` → batched messages, a SAB ring, or — on the pthread build — the voice's own native ring in hyphon_native memory, written in place; #1497) rather than one port message each. A transport stop is a `CANCEL_NOTES` record. See [docs/wasm/VOICE_CORE.md](docs/wasm/VOICE_CORE.md)
- **303 voice catalog**: `SynthParams.model303` (stable voice id, e.g. `stock-open303`, `experimental-01`) with legacy `engine303` mirror for older songs — see [docs/audio-engine/303-voices.md](docs/audio-engine/303-voices.md)
- **Per-voice 303 switching**: `model303` flows through `Open303Manager.setBass1Model/setBass2Model/setLead303Model` (and legacy `setBass1Engine/...`) into the `open303-processor` `set-303-model` message path
- **Current routing**:
  - `partB` / **SYNTH B** 303 waves → `bass1`
  - **BASS 2** 303 waves → `bass2`
  - `partA` / **SYNTH A LEAD** 303 waves → `lead303`
- **Prophecy formant routing**:
  - `prophecy-*` waves route via `ProphecyManager` (`partA` + `partB`) and `prophecy-processor` worklet to `prophecy_*` exports in `hyphon_native.wasm`.
- **Macro routing**:
  - `macro-*` models route via `MacroManager` (`partA` + `partB`) and the stereo `macro-processor` worklet to `macro_*` exports (8 voices per part, `NativeVoice<…, 2>`). A part that cannot run the engine plays the model's fallback waveform and reports it (Engine HUD). Plaits sources come from the `third_party/eurorack` + `third_party/stmlib` submodules, compiled from a staged copy with wasm denormal guards (`tools/plaits_sources.mjs`, `tools/plaits_wasm_patches.mjs`).

### Backend & Services
| Component | Technology | Purpose |
|-----------|------------|---------|
| Cloud API Client | TypeScript (`src/services/CloudStorage.ts`) | REST client for VPS storage |
| Cloud Server | Python FastAPI (`app.py`) | Async SFTP storage proxy |
| TTS Engine | Python/Pyodide (in-browser) | ONNX Runtime Web voice synthesis |
| Voice Mixer | Python/PyQt5 (`Supertonic-Voice-Mixer/`) | Desktop voice designer tool |

### Package Manager
The repository contains both `package-lock.json` and `pnpm-lock.yaml`. **CI/CD uses pnpm** (version 9, Node 22). Local development can use either `npm` or `pnpm`, but prefer `pnpm install --frozen-lockfile` to match CI.

---

## Directory Structure

```
/
├── src/                          # Main React application (~209 TS/TSX files)
│   ├── App.tsx                   # Root component (~1,900 lines), central state orchestration
│   ├── main.tsx                  # React root entry (StrictMode)
│   ├── components/               # UI components (~43 files)
│   │   ├── HardwareModule.tsx    # Main synth interface with knobs
│   │   ├── MainSequencer.tsx     # 32-step sequencer grid
│   │   ├── SamplerPanel.tsx      # Sampler with TTS controls
│   │   ├── SamplerVoicePanel.tsx # Per-bank sampler voice editor
│   │   ├── VoiceEditor.tsx       # Real-time voice parameter editor
│   │   ├── Studio3D.tsx          # 3D visualization (lazy loaded)
│   │   ├── CloudLibrary.tsx      # Cloud save/load UI
│   │   ├── AISongModal.tsx       # AI song generation modal
│   │   ├── RbsImportModal.tsx    # Rubberband/RBS import modal
│   │   ├── SongMode.tsx          # Pattern arrangement mode
│   │   ├── LiveKeyboard.tsx      # On-screen MIDI keyboard
│   │   ├── WaveformDisplay.tsx   # Sample waveform visualization
│   │   ├── PhonemePainter.tsx    # Phoneme alignment editor
│   │   ├── GamepadDebugger.tsx   # Gamepad input debugger
│   │   └── __tests__/            # Component tests (~13 files)
│   ├── engines/                  # Audio engine wrappers & DSP
│   │   ├── WasmOscillator.ts     # AssemblyScript bridge
│   │   ├── WebGpuOscillator.ts   # WebGPU compute backend
│   │   ├── RustOscillator.ts     # Rust/WASM bridge
│   │   ├── Open303Oscillator.ts  # TB-303 clone interface
│   │   ├── Open303Manager.ts     # JC-303 lifecycle manager
│   │   ├── SingingVoice.ts       # TTS/voice processing
│   │   ├── SingingVoiceManager.ts# Polyphonic TTS manager
│   │   ├── VoiceManager.ts       # Voice allocation
│   │   ├── Harmonizer.ts         # Vocal harmony engine
│   │   ├── MultisampleGenerator.ts
│   │   └── rubberband/           # Pitch/time stretch utilities
│   ├── hooks/                    # React hooks
│   │   ├── useAudioEngine.ts     # Central audio initialization
│   │   ├── useScheduler.ts       # requestAnimationFrame transport
│   │   ├── useStepHandler.ts     # Per-step audio triggering (stages in stepHandler/; step *editing* is sequencer/stepEdit/)
│   │   ├── useSongStorage.ts     # LocalStorage song persistence
│   │   ├── usePyodideEngine.ts   # Python/TTS engine loader
│   │   ├── useGamepad.ts         # Gamepad input handling
│   │   ├── useWebGPUScope.ts     # WebGPU oscilloscope
│   │   └── __tests__/            # Hook tests
│   ├── services/                 # External service integrations
│   │   ├── CloudStorage.ts       # VPS REST API client
│   │   ├── AISongStorage.ts      # AI song storage client
│   │   ├── Supertonic.ts         # TTS model loader
│   │   ├── VoiceDesigner.ts      # Voice designer service
│   │   └── WebGpuBackend.ts      # WebGPU initialization
│   ├── utils/                    # Utility functions
│   │   ├── audioExport.ts        # WAV export functionality
│   │   ├── xmExport.ts           # XM module export
│   │   ├── renderAudio.ts        # Offline audio rendering
│   │   ├── fft.ts / fftLoader.ts # FFT utilities
│   │   ├── musicTheory.ts        # Note/MIDI conversions
│   │   ├── clipboardUtils.ts     # Step copy/paste
│   │   ├── trackFreezer.ts       # Track bounce logic
│   │   └── xm_save_lib/          # XM file format library
│   ├── stores/                   # State stores
│   │   └── loadingProgressStore.ts
│   ├── audio-worklets/           # AudioWorklet processors (own tsconfig: ES2022 + @types/audioworklet, no DOM)
│   ├── shared/rt/                # Real-time code shared by main thread + worklets (ES2022-only tsconfig)
│   │   ├── sustain-processor.ts  # Sample sustain/loop/stretch
│   │   ├── open303-processor.ts  # TB-303 audio worklet
│   │   └── rubberband-processor.ts
│   ├── workers/                  # Web Workers
│   │   └── renderer.worker.ts    # Offline audio rendering
│   ├── types.ts                  # TypeScript type definitions
│   ├── constants.ts              # Default synth/drum values
│   ├── constants/appDefaults.ts  # App-level defaults & storage types
│   └── __tests__/                # Unit/integration tests (~33 files)
├── assembly/                     # AssemblyScript source
│   ├── oscillators.ts            # WASM oscillator DSP
│   ├── trackFreezer.ts           # Track rendering/bouncing
│   ├── fft.ts                    # FFT DSP
│   ├── audioExport.ts            # WAV export DSP
│   └── xmExport.ts               # XM export DSP
├── rust-audio/                   # Rust source code
│   ├── src/lib.rs                # WASM synthesis engine
│   ├── Cargo.toml                # Rust package config
│   └── Cargo.lock
├── dwgs-audio/                   # DWGS oscillator kernel (Rust, no_std, #1666)
│   ├── src/lib.rs                # additive harmonic-recipe waves + host tests
│   ├── Cargo.toml
│   └── Cargo.lock
├── emscripten/                   # C++ Emscripten build
│   ├── build.sh                  # Voice module (hyphon_native), both threading profiles
│   ├── build_rubberband.sh       # Rubberband-only build
│   ├── build_mix_bus.sh          # Offline mix bus (#1341)
│   ├── toolchain.json            # THE Emscripten pin (6.0.13) + Pyodide pin
│   ├── toolchain_env.sh          # Sourced by every em++ script; refuses any other emcc
│   ├── rubberband_wrapper.cpp    # Rubberband C++ interface
│   └── pre.js
├── third_party/open303/          # rosic Open303 DSP (vendored, MIT) — compiled into hyphon_native
├── rubberband/                   # Rubberband library source (in-repo, not submodule)
├── third_party/                  # Pinned DSP submodules: eurorack (Plaits) + stmlib — macro voices
├── Supertonic-Voice-Mixer/       # Python TTS tools
│   ├── voice-mixer.py            # PyQt5 voice designer GUI
│   └── helper.py                 # TTS model utilities
├── public/                       # Static assets + compiled WASM
│   ├── audio-worklets/           # Copied worklet files
│   ├── hyphon_native{,.st}.{js,wasm}  # Emscripten output (pthread workers are inlined)
│   ├── rubberband.wasm           # Rubberband binary
│   ├── pyodide.js                # Pyodide loader stub
│   ├── saw.wav / square.wav      # Native WAV oscillators
│   └── assets/                   # Additional static assets
├── tests/                        # Playwright E2E tests (~2 spec files)
├── tools/                        # Build scripts
│   └── render_hyphon_native_parity.mjs  # Render / heap gate for the built voice wasm
├── web/                          # Legacy/alternate web build (TTS ONNX demo)
│   ├── package.json
│   └── vite.config.js
├── app.py                        # FastAPI cloud storage server
├── deploy.py                     # Bundle deployment script (zip + HTTP POST)
└── docs/                         # Project documentation by topic
```

---

## Build Commands

### Development
```bash
# Install dependencies (pnpm preferred to match CI)
pnpm install --frozen-lockfile

# Start dev server (full native rebuild, then Vite)
pnpm run dev

# Fast restart after artifacts/stamps already match
pnpm run dev:fast

# Type check only
npx tsc -b

# Lint (default — gradual safety rules)
pnpm run lint

# Lint with full type-safety rule set (for CI gating once all areas are clean)
pnpm run lint:strict
```

### WASM Builds (Individual)
```bash
# Build all AssemblyScript WASM modules
pnpm run build:wasm

# Build specific AssemblyScript modules
pnpm run build:wasm:oscillators    # Oscillator DSP
pnpm run build:wasm:freezer        # Track freezer / rendering
pnpm run build:wasm:fft            # FFT DSP
pnpm run build:wasm:audioexport    # WAV export DSP
pnpm run build:wasm:xmexport       # XM export DSP

# Build Emscripten/Rubberband
pnpm run build:emcc
```

### Production Build
```bash
# Layered commands (all via pnpm)
pnpm run build:web              # tsc + Vite using already-built native artifacts
pnpm run build:native           # rebuild all Four Worlds
pnpm run build:native:changed   # rebuild only stale/missing worlds
pnpm run check:native           # preflight (no compile); prints the exact rebuild command
pnpm run build:release          # native + export check + web + dist/native-artifacts.json
pnpm run build                  # alias of build:release

# Output in dist/ directory. JS source maps are off unless HYPHON_SOURCEMAP=1.
```

### Testing
Before opening a PR, `pnpm run lint:ratchet` must exit 0, and `eslint-baseline.json` may only go down.

A row in `dist-budget.json` may only be raised in a PR that changes nothing but that file (and `docs/`); CI job `budget-ratchet` (`pnpm run check:budget-ratchet`, needs `origin/main` fetched) fails any PR that raises or removes a row next to other changes. Lowering a row is always fine.

`pnpm lint` also runs the dead-code gate (`scripts/knip-ratchet.mjs`, config `knip.json`): a module that no production entry reaches — `src/main.tsx` and everything it imports, lazily or as a `?worker&url` worklet / worker, plus `scripts/**` and `tools/**` — fails lint. A test import does not count. Delete it or wire it in; `knip-baseline.json` is empty since #1596 P4, so any orphan fails (`pnpm run lint:knip:update` refuses to re-add one).

Logging (#1596 P4): `no-console` bans `console.log` / `info` / `debug` in non-test `src/`. Use `log.debug` / `log.info` from `src/utils/log.ts` (debug prints only in a dev build or with `?debug` in the URL, never under Vitest), or `wlog` from `src/audio-worklets/wlog.ts` in worklet code. `console.warn` / `console.error` stay allowed. `clamp`, `lerp`, `midiToHz` and `hzToMidi` live in `src/utils/math.ts`; `src/utils/__tests__/mathHelpersGuard.test.ts` fails on a local copy.

Load worklet modules through `loadWorkletModule` (`src/audio/runtime/`), never `addModule` directly; resume the live context with `ensureRunning`, never `resume()` (see [docs/audio-engine/audio-runtime.md](docs/audio-engine/audio-runtime.md)).

```bash
# Run unit tests (default PR gate — hermetic, no WASM build)
pnpm run test:unit

# Integration tests (requires build:wasm + build:emcc)
pnpm run test:integration

# Performance benchmarks (isolated; scheduled CI / PR label `perf`)
pnpm run test:perf

# Native host 303 checks
pnpm run test:native

# All Vitest tiers sequentially
pnpm run test:all

# Run with Vitest UI (if configured)
npx vitest --ui

# Run Playwright E2E tests
npx playwright test
```

### AI songs
```bash
# Render an AISongData song headless and check it without listening (needs `pnpm run build` first):
# writes mix.wav, song.rbs/.mid/.xm and report.json (importer warnings, render report,
# per-stem peak / LUFS / RMS + spectral centroid per bar) into --out.
pnpm run ai-song:render path/to/song.json --out out/my-song [--formats wav,rbs,mid,xm] [--stems] [--engine303 open303|jc303] [--no-strict]
# Exit codes: 0 ok · 1 usage/boot · 2 validation (strict: any importer warning) · 3 render/export failure · 4 silent master
```
Format: [docs/ai-song-format.md](docs/ai-song-format.md). Command, report fields and the
`window.__HYPHON_AGENT__` hook (registered only with `?agent=1` / `?e2e=1`):
[docs/ai-song-render.md](docs/ai-song-render.md). Spec: `tests/ai-song-render.spec.ts`.

### Deployment
```bash
# Deploy dist/ to the configured server (requires DEPLOY_TOKEN)
DEPLOY_TOKEN=... pnpm run deploy
# Or: DEPLOY_TOKEN=... python deploy.py

# Preview the bundle without uploading
python deploy.py --dry-run
```

### Python Voice Mixer (Desktop Tool)
```bash
cd Supertonic-Voice-Mixer
pip install numpy sounddevice matplotlib PyQt5 onnxruntime
python3 voice-mixer.py
```

---

## The "Four Worlds" Rule

This project has **four distinct build environments**. **Never mix their build steps or toolchains**:

**No worklet-loaded wasm may grow memory or throw.** Every module an AudioWorklet
instantiates (`hyphon_native` both profiles, `rubberband`) links with
`ALLOW_MEMORY_GROWTH=0` and `-fno-exceptions`, with no embind
(`src/__tests__/wasmCompileFlags.test.ts`; `docs/wasm/BUILD_NOTES.md#fixed-voice-memory`).
Their exports are declared once, in `emscripten/wasm_export_manifest.json`.

### 1. AssemblyScript World (`/assembly`)
- **Source**: `*.ts` files with `// @mode: assemblyscript` header
- **Build**: `pnpm run build:wasm:oscillators`, `build:wasm:freezer`, `build:wasm:fft`, `build:wasm:audioexport`, `build:wasm:xmexport`
- **Output**: `src/wasm/*.wasm` (created at build time; not present in a clean checkout)
- **Bridge**: Corresponding engine files in `src/engines/`

### 2. Rust World (`/rust-audio`) — the `rust-*` oscillator voices (#1664)
- **Source**: `rust-audio/src/lib.rs`, a `no_std` cdylib (no dependencies, no
  wasm-bindgen, no allocator) exporting a plain C ABI (`rosc_*` oscillator and
  `rflt_*` filter, declared in `emscripten/wasm_export_manifest.json#rustOsc`).
- **Build**: `pnpm run build:wasm:rust` → `public/rust_osc.wasm` (the `rust-osc`
  native world; `build:native` builds it). The compiler and its wasm32 target are
  pinned in `rust-audio/rust-toolchain.toml` (same release as `dwgs-audio/` and
  `openrb338/`; rustup installs them on first use). Flags (`+simd128`, fixed memory, stack) come from
  `emscripten/wasm_memory_budget.json#rustOsc`; `tools/check_rust_osc_module.mjs`
  rejects a growable, importing or scalar-only module.
- **Runtime**: one `rust-osc-processor` AudioWorklet node per synth voice
  (`src/engines/RustOscillator.ts`, `RustWorkletBackend`). Never a main-thread
  buffer — that is what #1294 removed; `oscillatorEngineContract.test.ts`
  keeps it out.
- **Rust filter (#1672)**: the same module carries a resonant LP/BP/HP RBJ biquad
  (`rflt_*`, ABI 2) that any oscillator can select as `filterSource: 'rust'`; it
  runs as a separate stage node (`rust-filter-processor`, `src/engines/RustFilter.ts`),
  not inside the oscillator. A change to the `rflt_*` surface needs the manifest
  (`requiredFilter`), `src/audio-worklets/rustFilter.ts` and the hand-encoded
  fixture `src/test/helpers/rustOscWasmFixture.ts` updated together.
- **Tests**: `cargo test --release` in `rust-audio/` (scalar reference: alias
  energy, sine accuracy, DC, hostile input, filter coefficients and responses);
  `rustOscVoice.realWasm.test.ts` (integration tier: SIMD bit-identical to
  scalar, processor gate timing) and `rustFilter.realWasm.test.ts` (filter vs
  RBJ, == the WASM OSC filter, processor block handling).
- See `docs/wasm/BUILD_NOTES.md#rust-osc`.

### 2b. DWGS World (`/dwgs-audio`) — the `dwgs-*` oscillator voices (#1666)
- **What**: Korg's Digital Waveform Generator System, recovered from its orphan
  panel art: 17 waves (saw, square, 14 harmonic-recipe digital waveforms,
  keyboard-tracking noise) rendered **additively per sample**, so exactly
  band-limited. See `docs/audio-engine/dwgs-oscillator.md`.
- **Source**: `dwgs-audio/src/lib.rs`, a `no_std` cdylib (no dependencies, no
  libm, no allocator), C ABI `dwgs_*` (`wasm_export_manifest.json#dwgsOsc`).
- **Build**: `pnpm run build:wasm:dwgs` → `public/dwgs_osc.wasm` (the `dwgs-osc`
  native world; same wasm32 target as `rust-audio`). **Scalar**: no target
  feature. Memory/stack from `wasm_memory_budget.json#dwgsOsc`;
  `tools/check_dwgs_osc_module.mjs` rejects a growable, importing or v128
  module, a wrong wave count, or a wave that renders silence.
- **Runtime**: one `dwgs-osc-processor` AudioWorklet node per synth voice
  (`src/engines/DwgsOscillator.ts`, `DwgsWorkletBackend`). The backend is
  `entryOnly`: it serves `dwgs-*` parts only and is never another family's
  fallback. Wave ids live in `src/engines/dwgsWaves.ts` (persisted: append only).
- **Tests**: `cargo test --release` in `dwgs-audio/`; `dwgsOscModule.test.ts`
  (unit); `dwgsOscVoice.realWasm.test.ts` (integration: harmonics only, distinct
  waves, offline == live, processor gate timing).
- **DWGS filter (#1674)**: the same module carries a resonant LP/BP/HP 4-pole ladder with
  saturated feedback (`dflt_*`, `wasm_export_manifest.json#dwgsOsc.requiredFilter`, since ABI 2)
  that any oscillator can select as `filterSource: 'dwgs'`. Deliberately NOT the RBJ
  response of the other three filter sources (24 dB/oct, ladder resonance). Runs as a
  separate stage node (`dwgs-filter-processor`, `src/engines/DwgsFilter.ts`) on its own
  instance of `dwgs_osc.wasm`. A change to the `dflt_*` surface needs the manifest,
  `src/audio-worklets/dwgsFilter.ts` and `src/test/helpers/dwgsOscWasmFixture.ts` updated
  together; `dwgsFilter.realWasm.test.ts` is the integration test.
- **DWGS distortion (#1663)**: the same module (ABI 3) also carries a biased diode-pair saturation
  with a DC blocker (`ddst_*`, `wasm_export_manifest.json#dwgsOsc.requiredDistortion`), selectable
  after any oscillator and filter as `distortionSource: 'dwgs'`. Asymmetric on purpose (even
  harmonics), unlike the WASM OSC / Rust soft clip. Stage node `dwgs-distortion-processor`,
  bridge `src/engines/DwgsDistortion.ts`; `ddst_configure` takes the sample rate (for the
  blocker). A change to the `ddst_*` surface needs the manifest, `src/audio-worklets/dwgsDistortion.ts`
  and the fixture updated together; `dwgsDistortion.realWasm.test.ts` is the integration test.
- See `docs/wasm/BUILD_NOTES.md#dwgs-osc`, `#dwgs-filter` and `#dwgs-distortion`.
- **JS distortion (#1663)**: `distortionSource: 'native'` is the terminal fallback — a graph-native
  `WaveShaperNode` on `tanh(g·x)/tanh(g)` (`backends/nativeDistortion.ts` is the curve,
  `src/engines/NativeDistortion.ts` the stage, played through the `TableDistortionNode` the other
  table sources share). It needs no engine, module, GPU or runtime, so `getNativeDistortion()` is a
  process-wide singleton, not a slot the engine fills. `VoiceDistortion.apply` and the offline
  `acquireOfflineDistortionKernel` fall back to it when the requested source cannot run, reporting
  under the *requested* source's id with `activeBackend: 'native'` (never silent); only a context
  without `WaveShaperNode` is left undistorted (`distortion-source:native`). Do not add a source
  that cannot fall back to it. See `docs/wasm/BUILD_NOTES.md#js-distortion`.
- **WebGPU distortion (#1663)**: `distortionSource: 'webgpu'` is NOT a worklet stage either — the
  GPU bakes one `sin(π/2·tanh(g·x))` transfer curve per DRIVE step (101 × 4097, one dispatch,
  `src/engines/WebGpuDistortion.ts`; `backends/gpuDistortion.ts` is the f64 mirror) and a voice
  plays it through a native `WaveShaperNode` with dry / wet gains for MIX. It has its own slot
  (`getGpuDistortion`), not a `getDistortionStage` entry: `StagedDistortionSource` excludes it.
  A bake that is missing or failed falls back to the JS distortion (below) and says so.
  The WGSL carries its own `sin` (the built-in is allowed 2⁻¹¹ error); run
  `node tools/measure_gpu_distortion.mjs` (real adapter) after touching the shader.
  See `docs/wasm/BUILD_NOTES.md#webgpu-distortion`.
- **Pyodide distortion (#1663)**: `distortionSource: 'pyodide'` is the other table source (CPython
  cannot run in a worklet either). SciPy renders the same 101 × 4097 bank with a Gaussian-CDF curve,
  `erf(k·g·x)/erf(k·g)` (`generate_distortion_bank` in `src/pyodide/hyphon_engine.py`;
  `backends/pyodideDistortion.ts` is the f64 mirror, `src/engines/PyodideDistortion.ts` the bridge)
  and a voice plays it through the `WaveShaperNode` it shares with the WebGPU source
  (`TableDistortionNode`). Slot `getPyodideDistortion`, not a `getDistortionStage` entry. The runtime
  loads on demand: selecting the source requests it (`useRequestPythonForWaveforms`), and until it is
  ready — or if it failed — the note plays the JS distortion and says so (`distortion-source:pyodide`).
  Keep the constants in TS (the bank's size / steps / max gain are passed into Python).
  See `docs/wasm/BUILD_NOTES.md#pyodide-distortion`.
- **WebGPU filter (#1675)**: `filterSource: 'webgpu'` is NOT a worklet stage (a GPU cannot run in
  the audio thread) — it folds the RBJ response into every harmonic of the `wgsl-*` additive
  kernel (`WebGpuOscillator`, two passes; `gpuFilter.ts` is the f64 mirror) and the voice loops
  the result. Realtime goes through a bank cache (`src/engines/WebGpuFilter.ts`, one shape
  filtered for all 116 MIDI notes, `Voice.planGpuFilter`); a bank still baking, or any failure,
  plays the native filter. Because there is no host oscillator behind it, a note plays the part's
  basic *shape* on the GPU, not the part's engine. Offline: `src/audio/offline/OfflineGpuFilter.ts`.
  Do not name a WGSL struct member `filter` (reserved) — mocks cannot see it; run
  `node tools/measure_gpu_filter.mjs` (real adapter) after touching the shader.
  See `docs/wasm/BUILD_NOTES.md#webgpu-filter`.
- **Pyodide filter (#1676)**: `filterSource: 'pyodide'` is the other *table* filter (Python cannot
  run in the audio thread either). `generate_filtered_table()` in `src/pyodide/hyphon_engine.py`
  applies SciPy's `freqz` of the RBJ biquad to each harmonic of a periodic table (exact steady
  state); `src/engines/PyodideFilter.ts` caches tables per (shape, nearest note, filter cell) and
  `Voice.planTableFilter` (shared with WebGPU) plays them; the runtime loads on demand, and until
  it is ready notes use the native filter. A table filter is one `isTableFilterSource()` away from
  every `webgpu`-only branch: do not add `=== 'webgpu'` checks. `filterEngine.test.ts` needs
  `python3` + numpy + scipy. Offline: `src/audio/offline/OfflinePyodideFilter.ts`.
  See `docs/wasm/BUILD_NOTES.md#pyodide-filter`.
- **Filter cross-product (#1678)**: every `VOICE_FILTER_OSC_TYPES` family × every `FILTER_SOURCES`
  source × LP/BP/HP is a contract in `src/engines/__tests__/Voice.filterMatrix.test.ts` (driven by
  the UI's lists). A new oscillator family or filter source must be classified in
  `OWN_FILTER_SOURCE` (`filterSource.ts`) and gets matrix coverage automatically. The HUD shows one
  `filter: <host> ← <source>` row per pairing (`reportFilterPairing`), badged with the filter
  that actually runs; never report filter state through a single shared row.

### 3. Emscripten World (`/emscripten`)
- **Build**: `bash emscripten/build.sh`
- **Output**: `public/hyphon_native.{js,wasm}` (pthread) and `public/hyphon_native.st.{js,wasm}` (single-threaded); no `.worker.js` — the pinned emcc inlines pthread workers
- **Requires**: Emscripten **6.0.13** (`emscripten/toolchain.json`); `emscripten/toolchain_env.sh` fails the build on any other version
- **Release link**: `-O3 -flto`, no embind, no `main()`; `tools/render_hyphon_native_parity.mjs` is the gate for compiler / flag changes (`docs/wasm/BUILD_NOTES.md#render-parity`)
- **Wrappers**: Open303 (`open303_wrapper.cpp`), authentic JC303 multi-instance (`jc303_wrapper.cpp`), Prophecy formant (`prophecy_wrapper.cpp`), macro / Plaits (`macro_wrapper.cpp`)
- **Requires** the `third_party/eurorack` and `third_party/stmlib` submodules for the macro voices (`git submodule update --init --depth 1 third_party/eurorack third_party/stmlib`); `build.sh` names them when missing
- **Not** Rubber Band, the offline mix bus or the C++ OSC — each is its own module (below). No `-ffast-math` here; see `docs/wasm/BUILD_NOTES.md#fast-math`.

### 3b. Rubber Band World (`/rubberband` + `emscripten/build_rubberband.sh`)
- **Build**: `pnpm run build:wasm:rubberband`
- **Output**: `public/rubberband.wasm` only. No glue: the worklets instantiate it by hand (`src/audio-worklets/rubberband/instantiate.ts`, `docs/wasm/BUILD_NOTES.md#rubberband-no-glue`)
- **Why separate**: its ~40 MB stretch transient must not share a heap with the live 303 voices, and nothing ever called it through `hyphon_native`. See `docs/wasm/BUILD_NOTES.md#module-split`.
- **ABI**: plain `extern "C"` `rb_*` (stretcher) and `rb_fx_*` (vocal FX) over opaque handles: no embind, no exceptions, fixed 64 MB memory. TS callers use `src/audio-worklets/rubberband/stretcher.ts` (`docs/wasm/BUILD_NOTES.md#rubberband-fixed-memory`).

### 3c. Mix Bus World (`emscripten/mix_bus.cpp` + `emscripten/build_mix_bus.sh`)
- **Build**: `pnpm run build:wasm:mixbus`
- **Output**: `public/mix_bus.wasm`: a standalone module with zero imports and fixed memory, and no JS glue
- **Used by**: `src/workers/mixBus.worker.ts` only (stem-export drum/master sums, #1341). It is never on the main thread; the JS path is the fallback. See `docs/wasm/BUILD_NOTES.md#mix-bus`.

### 3c'. C++ OSC World (`emscripten/cpp_osc.cpp` + `emscripten/build_cpp_osc.sh`) — the `cpp-*` oscillator voices (#1665)
- **Build**: `pnpm run build:wasm:cpp` → `public/cpp_osc.wasm` (the `cpp-osc` native world; `build:native` builds it with the pinned em++)
- **Output**: a `STANDALONE_WASM` reactor: zero imports, no JS glue, fixed 2-page memory (`wasm_memory_budget.json#cppOsc`), C ABI `cosc_*` (`wasm_export_manifest.json#cppOsc`, typed into `src/shared/rt/cppOscExports.ts`). **Scalar** on purpose (no `-msimd128`); `tools/check_cpp_osc_module.mjs` rejects a growable, importing or v128 module.
- **Why separate**: one instance per synth voice, each with 33 KiB of BLEP/BLAMP tables — not something to multiply inside `hyphon_native`'s voice heap.
- **Runtime**: one `cpp-osc-processor` AudioWorklet node per synth voice (`src/engines/CppOscillator.ts`, `CppWorkletBackend`); offline bounces via `src/audio/offline/OfflineCppOscEngine.ts`, bit-identical. Never a main-thread buffer (`oscillatorEngineContract.test.ts`).
- **C++ filter (#1673)**: the same module carries a resonant LP/BP/HP trapezoidal state variable filter (`cflt_*`, ABI 2) that any oscillator can select as `filterSource: 'cpp'`; it runs as a separate stage node (`cpp-filter-processor`, `src/engines/CppFilter.ts`) on its own instance of `cpp_osc.wasm` (never `hyphon_native`). A change to the `cflt_*` surface needs the manifest, `pnpm run gen:native-types`, `src/audio-worklets/cppFilter.ts` and the hand-encoded fixture `src/test/helpers/cppOscWasmFixture.ts` updated together.
- **C++ distortion (#1663)**: the same module (ABI 3) also carries a tanh soft-clip waveshaper (`cdst_*`, in `wasm_export_manifest.json#cppOsc.required`): a Padé [7/6] tanh held at |x| = 4.5, gain `24^drive` (exponential, unlike the WASM OSC / Rust `1 + 23·drive`), `f32x4` where the build has SIMD and a bit-identical scalar twin (`cpp_osc_scalar.wasm`, no FMA, no `-ffast-math`). Selectable after any oscillator and filter as `distortionSource: 'cpp'`; stage node `cpp-distortion-processor`, bridge `src/engines/CppDistortion.ts`, its own instance of `cpp_osc.wasm`. Stateless, so `cdst_configure(drive, mix)` takes no sample rate. A change to the `cdst_*` surface needs the manifest, `pnpm run gen:native-types`, `src/audio-worklets/cppDistortion.ts` and the fixture `src/test/helpers/cppOscWasmFixture.ts` updated together; `cppDistortion.realWasm.test.ts` is the integration test (it checks SIMD == scalar to the bit). The panel is brushed silver with a rainbow edge (`src/components/distortionSilver.ts`). See `docs/wasm/BUILD_NOTES.md#cpp-distortion`.
- **Tests**: `src/__tests__/cppOscModule.test.ts` (unit, hermetic); `cppOscVoice.realWasm.test.ts` (integration: alias floor, offline == live, processor gate timing) and `cppFilter.realWasm.test.ts` (filter vs RBJ, == the WASM OSC and Rust filters, smooth sweeps, processor block handling). See `docs/wasm/BUILD_NOTES.md#cpp-osc` and `#cpp-filter`.

### 3d. openrb-338 World (`/openrb338`): **opt-in, not shipped**
- **Source**: a standalone Rust crate (not in any workspace) holding openrb-338's bit-exact ReBirth 2.01 TB-303, with an adapter and a C ABI. **GPL-3.0-only**, with its own `LICENSE`. Toolchain pinned in `openrb338/rust-toolchain.toml`.
- **Build**: `pnpm run build:wasm:openrb338` → `openrb338/pkg/openrb338.wasm` (gitignored, no imports). Not part of `build:native`, and never copied into `public/` until the licence decision says it ships.
- **Verify**: `pnpm run verify:openrb338` runs the cargo tests and the wasm check against upstream openrb-338, which must match bit for bit at 44.1 kHz.
- **Never** link it into `hyphon_native` or `rust-audio`. See `docs/audio-engine/openrb338-voice.md`.

### 4. JC-303 (no standalone world)
- JC303 runs inside `hyphon_native` (`emscripten/jc303_wrapper.cpp`, rosic DSP vendored in `third_party/open303/`). The standalone `public/jc303*` build is retired and `scripts/check-release-dist.mjs` fails a `dist/` that ships one. See `docs/wasm/BUILD_NOTES.md#standalone-jc-303-memory-budget`.

---

## SharedArrayBuffer Requirements

This project uses `SharedArrayBuffer` for audio thread communication (pthreads in WASM). The Vite dev server is configured with the required headers:

```javascript
// vite.config.ts
server: {
  headers: {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
  }
}
```

**If deploying to a new environment, these headers MUST be set or the app will fail to load.** The pthread profile of the Emscripten native module requires this.

---

## WASM Change Detection

**Critical**: After modifying any C++, Rust, or AssemblyScript source, you MUST rebuild the corresponding WASM module. The `public/` directory contains compiled binaries that Vite serves directly — stale binaries will be loaded if not rebuilt. Run `pnpm run check:native` to see the targeted command, or `pnpm run build:native:changed`.

---

## Code Style Guidelines

### TypeScript
- **Strict mode enabled** (`strict: true` in `tsconfig.app.json`)
- **Target**: `ES2022` with modern DOM APIs
- **JSX transform**: `react-jsx`
- **Import alias**: `@/` maps to `src/` (configured in `vite.config.ts` and `tsconfig.app.json`)
- **Module resolution**: `bundler`
- **`verbatimModuleSyntax`**: `true` — use `import type` for type-only imports
- **`noUnusedLocals`** and **`noUnusedParameters`**: **disabled** in `tsconfig.app.json` (rely on ESLint instead)
- **`erasableSyntaxOnly`**: `true` — no enum/namespace emit

### ESLint Configuration
The project uses `typescript-eslint` with the flat config format (`eslint.config.js`) on top of **`recommendedTypeChecked`** (type-aware linting via `tsconfig.eslint.json`). Many stylistic rules remain intentionally disabled for rapid prototyping:

- `@typescript-eslint/no-unused-vars`: **off**
- `@typescript-eslint/no-explicit-any`: **off**
- `@typescript-eslint/ban-ts-comment`: **off**
- `react-hooks/exhaustive-deps`: **off**
- `react-refresh/only-export-components`: **off**
- `react-hooks/rules-of-hooks`: **off**
- `no-var`: **off**
- `no-empty`: **off**

#### Gradual type-safety ratchet (`eslint.config.js`)

Nine high-value safety rules live in `gradualTypeRules` and are **off globally** so `pnpm lint` stays green while each surface is cleaned up:

| Rule | Purpose |
|------|---------|
| `@typescript-eslint/no-floating-promises` | Catch un-awaited promises (audio/engine paths) |
| `@typescript-eslint/no-unsafe-assignment` | Block `any` flowing into typed variables |
| `@typescript-eslint/no-unsafe-member-access` | Block property access on `any` |
| `@typescript-eslint/no-unsafe-call` | Block calling `any` values |
| `@typescript-eslint/no-unsafe-return` | Block returning `any` from typed functions |
| `@typescript-eslint/no-unsafe-argument` | Block passing `any` to typed parameters |
| `@typescript-eslint/no-misused-promises` | Catch promises in non-async contexts |
| `@typescript-eslint/require-await` | Flag async functions with no `await` |
| `@typescript-eslint/no-redundant-type-constituents` | Simplify redundant union/intersection members |

**Rollout order** (enable per-directory overrides in `eslint.config.js` as each area is fixed):

1. `src/utils/**` + `src/engines/**` — **done** (`no-floating-promises` + `no-unsafe-assignment`)
2. `src/hooks/**` — **done** (`no-floating-promises` + `no-unsafe-assignment`)
3. `src/stores/**` — **done** (`no-floating-promises` + `no-unsafe-assignment`)
4. `src/components/**` — **done** (`no-floating-promises` + `no-unsafe-assignment`)

**Commands:**

| Command | Behaviour |
|---------|-----------|
| `pnpm run lint` | Default lint; gradual rules off except in cleaned directories |
| `pnpm run lint:strict` | Sets `ESLINT_STRICT=1` — enables the full `gradualTypeRules` set project-wide. Runs as a non-blocking `lint-strict` CI job (`continue-on-error: true`) so ratchet progress is visible without gating merges |

**Contributor / agent expectations when fixing violations:**

- Prefer narrowing and proper typing over `as` assertions or new `eslint-disable` comments.
- Any new `eslint-disable` must include an explanatory comment **and** an issue link.
- When touching files in a cleaned directory, migrate remaining `../` imports to the `@/` path alias.

Global ignores include: `dist/`, `emsdk/`, `assembly/`, `emscripten/`, `third_party/open303/`, `rubberband/`, `public/`.

### React Patterns
- Functional components with hooks
- Custom hooks for complex logic (see `src/hooks/`)
- Memoization with `useMemo`, `useCallback`, `memo` for performance-critical paths
- Lazy loading for heavy components (`Studio3D`)
- Refs for audio engine instances (avoid re-renders)

### Audio Engine Patterns
- Audio engines are initialized in `useAudioEngine` hook
- Worklets are loaded asynchronously — check `isReady` before use
- Master gain/panner chain: sources → filters/effects → master gain → master saturation → master panner → reverb send → destination
- Active note tracking via refs (`Map` for synth and sampler note IDs)

---

## Testing Strategy

### Unit Tests (Vitest)
- **Location**: `src/__tests__/*.{test.ts,test.tsx}` (~33 files)
- **Components**: `src/components/__tests__/*.{test.ts,test.tsx}` (~13 files)
- **Engines**: `src/engines/__tests__/*.{test.ts,test.tsx}`
- **Hooks**: `src/hooks/__tests__/*.{test.ts,test.tsx}`
- **Utils**: `src/utils/__tests__/*.{test.ts,test.tsx}`
- **Services**: `src/services/__tests__/*.{test.ts,test.tsx}`
- **Environment**: `happy-dom`
- **Setup**: `vitest.setup.ts` (shared mocks); `vitest.setup.unit.ts` (strict fetch guard for unit tier)

### Test Categories
1. **Engine Tests**: `WasmOscillator`, `WebGPU`, `SingingVoice`, `SingingVoiceManager`, `FormantShifter`
2. **Component Tests**: `Knob`, `Sequencer`, `SamplerPanel`, `VoiceEditor`, `HardwareModule`, `NoteSelector`, `WaveformSelector`, `DragValue`
3. **Integration Tests**: Full audio pipeline, TTS integration (`SingingVoice.integration.test.ts`)
4. **Performance Tests**: `SamplerPanel.perf.test.tsx`, `audioExport.perf.test.ts`, `useAudioEngine.perf.test.tsx`, `wasmMigration.bench.test.ts`
5. **Accessibility Tests**: `AppAccessibility.test.tsx`, `AutomationStepA11y.test.tsx`, `LiveKeyboardA11y.test.tsx`, `SongModeA11y.test.tsx`, `VoiceEditorA11y.test.tsx`

### E2E Tests (Playwright)
- **Location**: `tests/*.spec.ts`
- **Config**: `playwright.config.ts` (owns the dev/preview server via `webServer`)
- **Base URL**: `http://127.0.0.1:5173`
- **Shared helpers**: `tests/helpers/boot.ts` — use these instead of hand-rolling
  a boot sequence per spec.

#### E2E smoke path (how to drive the UI)

1. **Boot** — `initializeHyphonAudio(page)`. Navigates with `?e2e=1`, waits for
   `INITIALIZE SYSTEM` to be *enabled* (it stays disabled until the
   hyphon_native probe settles; Python/Pyodide never gates it), clicks it with a real gesture (required to unlock
   the AudioContext, especially on WebKit), then waits out the LoadingOverlay
   and dismisses HelpTip pins / toasts that would steal clicks.
2. **The rack mounts ONE module at a time** — `Rack` renders
   `modules[selectedTrack]`, so `SYNTH B` / `BASS 2` do not exist in the DOM
   until their track is selected. Use `openRackModule(page, 'BASS 2')`, which
   clicks the sequencer row header and returns the mounted module.
3. **Waveform selection is two-level** — oscillator family
   (`selectOscillatorFamily(module, 'open303')`, addressed by badge text) and
   then the shape (`Select Rust SAW waveform`).
4. **Clicking module controls** — use `clickControl(locator)`. The knob REC
   overlay can cover the *centre* of a compact selector button; `clickControl`
   probes for a point the control actually owns instead of force-clicking
   through to the REC button. Prefer it over `domClick`, which dispatches an
   event no real user can produce.
5. **Status pills** — the header holds several `role="status"` nodes; use
   `engineStatusIndicators(page)`, not a bare `getByRole('status')`.

**Browser launch flags are per-project.** `--autoplay-policy` is Chromium-only;
putting it in the shared `use` block aborts WebKit at launch ("Cannot parse
arguments"). Firefox takes `firefoxUserPrefs` instead.

### Mocking
- `AudioContext` fully mocked in `vitest.setup.ts`
- `AudioWorkletNode` stubbed
- `Worker` constructor mocked
- WebGPU APIs mocked where needed
- IndexedDB mocked for tests

---

## CI/CD

### GitHub Actions Workflows
Located in `.github/workflows/`:

1. **CI** (`ci.yml`)
   - Triggers on push/PR to `main`
   - Runs on `ubuntu-latest`
   - Steps: checkout with submodules → setup pnpm (version from `packageManager`, pnpm 12) → setup Node 22 → setup Emscripten (version read from `emscripten/toolchain.json`) → install dependencies → build WASM → lint (continue-on-error) → test with Vitest (`--pool forks`). Rust: `rustup toolchain install` in `rust-audio/`, which installs the release and wasm32 target pinned by the `rust-toolchain.toml` of `rust-audio` and `dwgs-audio` (the `rust-*` and `dwgs-*` voices); `openrb338` stays opt-in.

2. **Diagnostic Build & Test** (`debug_build.yml`)
   - Triggers on push/PR to `main`/`master` and `workflow_dispatch`
   - Builds the full Emscripten WASM modules
   - Builds the Vite app and uploads `dist/` artifacts

3. **Playwright E2E** (`playwright-e2e.yml`)
   - Triggers on push/PR to `main`
   - `Build` makes the release bundle once; a matrix of `E2E (…)` jobs tests it with one worker each
   - `E2E summary` merges the reports and is the check to require (`docs/BUILD_HEALTH.md#what-a-merge-needs`)

---

## Deployment

### Prerequisites
1. Build production assets: `pnpm run build`
2. Verify `dist/` directory exists and contains all WASM files
3. Ensure server has COOP/COEP headers configured (for threaded WASM)

### VPS Storage (Primary)
- **Client**: `src/services/CloudStorage.ts`
- **Base URL**: `https://storage.noahcohn.com` (nginx on 443; do not use `:8000`, it is plain HTTP and fails with `ERR_SSL_PROTOCOL_ERROR`)
- Provides REST API for songs, patterns, banks, samples
- Endpoints:
  - `GET /api/songs` — List songs (with optional `?type=` and `?search=`)
  - `POST /api/songs` — Upload song
  - `GET /api/songs/{id}` — Get song data
  - `DELETE /api/songs/{id}` — Delete song
  - `PATCH /api/songs/{id}` — Update song metadata

### FastAPI Cloud Server (`app.py`)
- Runs on port **7860** by default
- Uses async SFTP via `paramiko` with a connection pool (`SFTPPool`, max 5 connections) and `ThreadPoolExecutor` (max 10 workers)
- In-memory caching for library lists (30 seconds via `aiocache`)
- GZip compression enabled for responses > 1000 bytes
- `INDEX_LOCK` (asyncio.Lock) prevents concurrent index corruption during uploads/deletes
- **Environment Variables**:
  - `FTP_HOST` — SFTP server hostname
  - `FTP_USER` — SFTP username
  - `FTP_PASS` — SFTP password
  - `FTP_PORT` — SFTP port (default: 22)
  - `FTP_DIR` — Base directory (default: `storage.1ink.us`)

### Frontend Deploy Script (`deploy.py`)
- Zips the contents of `dist/` and POSTs the archive to the deploy endpoint, which extracts it into the remote target folder (`hyphon`)
- Stdlib only — no `paramiko`/`requests` install needed
- Requires `DEPLOY_TOKEN` in the environment; **fails closed if unset**. Never hardcode it — this repository is public
- Endpoint defaults to `https://storage.noahcohn.com/api/deploy/web-sequencer/bundle`; override with `DEPLOY_ENDPOINT`
- Excludes `.map` files by default (~11 MB vs ~36 MB); pass `--include-sourcemaps` to ship them
- Does **not** deploy JC-303 / wasm assets served from `wasm.noahcohn.com` — deploy those independently if they changed

---

## Security Considerations

1. **SFTP Credentials**: Cloud storage uses environment variables for SFTP credentials. Never commit credentials to the repository.

2. **CORS**: The FastAPI backend (`app.py`) has CORS configured with `allow_origins=["*"]`. Restrict this in production if needed.

3. **File Uploads**: Sample uploads are validated by extension. Additional sanitization is recommended for production.

4. **Pyodide Execution**: Python code runs in a WebAssembly sandbox via Pyodide. Do not expose sensitive APIs to the Python environment.

5. **Deploy Token**: `deploy.py` reads `DEPLOY_TOKEN` from the environment and refuses to run without it. Earlier revisions of this script are reported to have carried a hardcoded token fallback in this public repo — that token should be treated as compromised and rotated on the VPS.

---

## Key Type Definitions

### Track Structure
```typescript
type TrackKey = 'partA' | 'partB' | 'bass2' | 'kick' | 'snare' | 'closedHat' | 'openHat' | 'sampler';

interface Pattern {
  partA: PartSequence;
  partB: PartSequence;
  bass2: PartSequence;
  kick: PartSequence;
  snare: PartSequence;
  closedHat: PartSequence;
  openHat: PartSequence;
  sampler: PartSequence[]; // Array of 8 sequences
}

interface PartSequence {
  steps: (Note | null)[];   // length is NOT assumed to be 32 — reads past the end are rests
}

// Song-wide meter (SavedSongData v4, lives in transportMixStore) — see docs/audio-engine/pattern-length-meter.md
interface SongMeter {
  stepCount: number;                              // 1–64 16th steps, default NUM_STEPS (32)
  timeSignature: [number, number];                // bar = num * 16 / den steps
  trackLengths: Partial<Record<TrackKey, number>>; // per-track loop (polyrhythm)
  swing: number;                                  // MPC percent, 50 = straight
}

interface Note {
  note: string;        // e.g., 'C4'
  velocity: number;    // 0-1
  length?: number;     // Duration in steps
  slide?: boolean;     // Portamento
  chord?: string[];    // Additional notes
  timbre?: number;     // 0-1 tonal character
  probability?: number;// 0-1 chance of triggering
  microtiming?: number;// -0.5 to 0.5 step offset
  reverse?: boolean;   // Reverse playback (sampler)
  sliceIndex?: number; // Phoneme/slice index (sampler)
}
```

---

## Automation + RBS Import Architecture

- Parser: `src/importers/rbs/RbsParser.ts` parses fixed-offset `.rbs` binary content into `RawRbsData`.
- Importer: `src/importers/rbs/RbsImporter.ts` converts RBS patterns/params/automation into `HyphonSong`.
  - PCF conversion is controlled by `convertPcfToAutomation` and `importPcfAsFilter`.
  - TB-303 automation IDs map to Hyphon targets (`synthA`, `synthB`, `master`) with normalized values.
- Scheduler: `src/audio/automation/AutomationScheduler.ts` schedules lane/TRAK events on the audio clock and routes Open303 parameter updates via `Open303Manager.scheduleParamAtTime`.
- Focused tests:
  - `src/__tests__/RbsParser.test.ts`
  - `src/__tests__/RbsImporter.test.ts`
  - `src/__tests__/AutomationScheduler.test.ts`

---

## Common Pitfalls

1. **"WASM not found" errors**: Check that all build steps completed and files exist in `public/`. Run `pnpm run build:wasm` and `pnpm run build:emcc`.

2. **AudioContext suspended**: Browsers require user interaction before the audio context can resume. The `useAudioEngine` hook handles this, and the UI has an explicit "Start Audio" overlay (`StartOverlay`).

3. **SharedArrayBuffer errors**: Server headers must include COOP/COEP. Check the browser console for specific errors. The single-threaded `hyphon_native.st` profile does not require these headers.

4. **Emscripten build failures**: The em++ scripts need exactly the version in `emscripten/toolchain.json` and say so (`❌ Emscripten X is required`) when they find another. They accept a matching `emcc` on `PATH`, then `$HYPHON_EMSDK`, then the usual `emsdk_env.sh` locations.

5. **AudioWorklet not loading**: Worklets must be loaded from the same origin or with proper CORS. Vite dev server handles this; production servers must be configured accordingly.

6. **Pyodide initialization (on demand)**: the Python table engine is not on the playback path and nothing loads it at boot. `src/pyodide/pythonEngineStore.ts` starts it when something asks — a `pyodide-*` waveform (`useRequestPythonForWaveforms`), `requestPythonEngine()` for an explicit Python render, or the start overlay's LOAD control — by dynamically importing `src/pyodide/bootstrap.ts`, which loads the vendored runtime from `public/pyodide/` (`pnpm run vendor:pyodide`; no CDN) and sets `globalThis.hyphonPyodide` / fires `hyphon-pyodide-ready`. A timeout or missing `public/pyodide/` is a degradation report (`python-table-engine`, retryable), not a disabled transport; `pyodide-*` waveforms then fall back through `BackendRegistry`. `renderDrumToBuffer` renders the live drum kit (offline `drumkit_*` voice); `generate_kick/snare/hat` run only for an explicit `options.python` render.

7. **Open303 sources missing**: `third_party/open303/` is vendored in the repo (no submodule); restore it with `git checkout -- third_party/open303`

8. **Stale `src/wasm/` directory**: This folder is generated during AssemblyScript builds. If it is missing, AssemblyScript modules will fail to load in dev. It is not committed to git.

9. **Root hygiene**: `scripts/check-root.mjs` (wired into `pnpm run lint`) enforces an **explicit allowlist** of every file and directory permitted at the repo root — `ALLOWED_ROOT_FILES` / `ALLOWED_ROOT_DIRS` in that script. Anything not on it fails the build by name, so:
   - No new root-level one-off `.py`/`.cjs`/`.sh` patch scripts, `*_plan.md`, screenshots, captured command output, or scratch `.txt`/`.patch` files. Helper scripts that are actually reused live under `scripts/` or `tools/`; one-shot codemods belong in your PR description, not a committed file.
   - Scratch output from an agent session (verification screenshots, test logs, build logs) does not belong in the tracked tree at all — write it to `test-results/`, `.swarm-state.md`, or a session scratch/temp directory instead, and check `.gitignore` before adding a new file extension pattern at root.
   - Adding a new file or directory that *should* live at the root (a new config file, a new sibling project) means adding it to the allowlist in the same commit, with a one-line reason in the surrounding comment.

---

## Cursor Cloud specific instructions

### One-time toolchain setup (not in the VM update script)

WASM artifacts are gitignored; a fresh checkout needs a one-time native toolchain install before the first dev session:

1. **Emscripten 6.0.13** (the pin in `emscripten/toolchain.json`, which CI reads): clone to `$HOME/emsdk`, run `./emsdk install 6.0.13 && ./emsdk activate 6.0.13`. On linux-x64 `pnpm run setup:emsdk` installs the same pinned build into `.cache/emsdk` with no git/emsdk checkout (found automatically by `emscripten/toolchain_env.sh`). The build scripts find `$HOME/emsdk` themselves (or set `HYPHON_EMSDK`) and refuse any other version.
2. **Rust**: install [rustup](https://rustup.rs); each crate's `rust-toolchain.toml` pins the compiler and its `wasm32-unknown-unknown` target, installed on first use — `build:native` builds `public/rust_osc.wasm` with plain `cargo` (no wasm-pack, no wasm-bindgen); `pnpm run build:wasm:rust` tells you if cargo or the target is missing.
3. **Git submodules**: `git submodule update --init --recursive` (`third_party/eurorack` + `third_party/stmlib`, for the macro voices; the Open303 DSP is vendored and needs no submodule).

### First WASM build per workspace

After `pnpm install`, with Emscripten sourced:

```bash
pnpm run build:native    # AssemblyScript + hyphon_native + Rubber Band + mix bus (~2 min)
```

Re-run `pnpm run build:native:changed` after changing `assembly/`, `rust-audio/`, `dwgs-audio/`, `emscripten/`, or `third_party/open303/` sources. `pnpm run check:native` / `dev:fast` fail closed and print the targeted command when stamps or outputs are stale.

### Running the main DAW locally

| Task | Command |
|------|---------|
| Dev server (fast restart) | `pnpm run dev:fast` |
| Dev server (rebuilds WASM every start) | `pnpm run dev` |
| Unit tests | `CI=true pnpm run test:unit` |
| Integration tests | `CI=true pnpm run test:integration` (after `build:wasm` + `build:emcc`) |
| Lint | `pnpm run lint` |
| Lint (strict / future CI gate) | `pnpm run lint:strict` |
| Production build | `pnpm run build` |

Only the **Vite dev server on port 5173** is required for interactive development. The FastAPI cloud API (`app.py`, port 7860) and remote storage are optional.

### Hello-world smoke test

1. Open http://localhost:5173
2. Click **INITIALIZE SYSTEM** (user gesture required for Web Audio)
3. Program a kick on step 1 in the sequencer grid
4. Click **▶ PLAY** — playhead should advance and the kick should trigger

### Gotchas

- **`pnpm run dev` is slow**: it always rebuilds all Four Worlds before Vite. Use `pnpm run dev:fast` after a successful `build:native` / `build:native:changed` when source hashes still match.
- **COOP/COEP headers**: Vite sets these automatically; required for threaded WASM (`SharedArrayBuffer`).
- **wasm-pack**: not used. `rust-audio/` and `dwgs-audio/` build with plain `cargo` (`pnpm run build:wasm:rust`, `pnpm run build:wasm:dwgs`).
- **Missing `src/wasm/oscillators.wasm`**: `wam-*` waveforms fall back down the documented chain to the JS oscillator and say so in the EngineHUD. Run `pnpm run build:wasm:oscillators`.

---

## Resources

- **303 Voices catalog**: [docs/audio-engine/303-voices.md](docs/audio-engine/303-voices.md) — selectable TB-303 models, WASM registry, migration, tests
- **High-fid 303 path**: [docs/audio-engine/303-gpu-highfid.md](docs/audio-engine/303-gpu-highfid.md) — offline CPU/GPU authenticity tier, fallback, FAQ (epic #972)
- **Supertonic TTS**: https://github.com/supertone-inc/supertonic
- **Rubberband Library**: https://breakfastquay.com/rubberband/
- **JC-303 / Open303 / Prophecy / drumkit / macro wrappers**: `emscripten/open303_wrapper.cpp`, `emscripten/jc303_wrapper.cpp`, `emscripten/prophecy_wrapper.cpp`, `emscripten/drumkit_wrapper.cpp`, `emscripten/macro_wrapper.cpp`
- **Macro voices (Plaits)**: [docs/audio-engine/macro-voices.md](docs/audio-engine/macro-voices.md); licences: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- **Analog drum kit**: [docs/audio-engine/drumkit.md](docs/audio-engine/drumkit.md)
- **Emscripten**: https://emscripten.org/
- **AssemblyScript**: https://www.assemblyscript.org/
