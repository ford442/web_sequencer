# Documentation index

Single entry point for all **live** Hyphon documentation. Historical planning scratch lives under [docs/archive/](docs/archive/).

---

## Start here

| Audience | Read first |
|----------|------------|
| New contributors | [README.md](README.md) → [AGENTS.md](AGENTS.md) |
| AI agents (Claude, Copilot, Jules) | [AGENTS.md](AGENTS.md) → [CLAUDE.md](CLAUDE.md) |
| Architecture deep-dive | [docs/DEVELOPER_CONTEXT.md](docs/DEVELOPER_CONTEXT.md) |
| Subsystem docs by topic | [docs/README.md](docs/README.md) (mirrors tables below) |

---

## Root documents (allowlisted)

Only these markdown files may live at the repository root. `pnpm run check:root` (part of `pnpm lint`) enforces the list.

| File | Description |
|------|-------------|
| [README.md](README.md) | Project overview, features, quick-start, TTS model setup |
| [AGENTS.md](AGENTS.md) | Agent guide: architecture, Four Worlds build rule, commands, pitfalls |
| [CHANGELOG.md](CHANGELOG.md) | Release and feature changelog |
| [CLAUDE.md](CLAUDE.md) | Claude-specific dev guide: stack, structure, debugging |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | Licence notices of vendored code compiled into the build (Plaits / stmlib, MIT); ships in `dist/` |
| [DOCS.md](DOCS.md) | This index |

---

## `docs/` — general

| File | Description |
|------|-------------|
| [docs/README.md](docs/README.md) | Subsystem doc index (duplicate navigation aid) |
| [docs/DEVELOPER_CONTEXT.md](docs/DEVELOPER_CONTEXT.md) | Onboarding context and architecture overview |
| [docs/BUILD_HEALTH.md](docs/BUILD_HEALTH.md) | Which checks a merge needs, how E2E runs, and the dated CI/build health log |
| [docs/deployment/RELEASE_BUILD.md](docs/deployment/RELEASE_BUILD.md) | Fresh-checkout release build, native artifacts without emsdk, justified build warnings, staging deploy + header check |
| [docs/deployment/VISUAL_REGRESSION.md](docs/deployment/VISUAL_REGRESSION.md) | Viewport x state visual-regression matrix, baselines, State of the App report |
| [docs/weekly_plan.md](docs/weekly_plan.md) | **History, not current:** the weekly planning log, last run 2026-11-09. Open work is on the GitHub issue board |
| [docs/features-implementation.md](docs/features-implementation.md) | Feature implementation tracking notes |
| [docs/automation.md](docs/automation.md) | Automation scheduler + RBS import architecture |
| [docs/ai-song-format.md](docs/ai-song-format.md) | AI song JSON schema (`AISongData` v1.0 / v1.1 song mode): required fields, patterns + song rows, ignored fields, examples |
| [docs/ai-song-agent-brief.md](docs/ai-song-agent-brief.md) | Prompt-ready (≤150 lines) spec for agents writing `AISongData`: tracks, idioms, audible lanes, limits, a validated example, the render command. Pairs with [docs/schemas/ai-song.schema.json](docs/schemas/ai-song.schema.json) (generated; `pnpm run check:ai-song-schema`) |
| [docs/ai-song-render.md](docs/ai-song-render.md) | `pnpm run ai-song:render`: render an AI song headless, `report.json` metrics + exit codes, the `window.__HYPHON_AGENT__` hook |
| [docs/coproducer.md](docs/coproducer.md) | Co-producer agent: `exportAISong()` (the importer's inverse) and the seven tools (`get_song`, `edit_pattern`, `set_params`, …), validation, undo, the agent hook, phases |
| [docs/session-launcher.md](docs/session-launcher.md) | Session / clip launcher: quantization, capture, MIDI/gamepad |
| [docs/session-pack-format.md](docs/session-pack-format.md) | Session packs (`.hyphonpack.json`): versioned format, validation limits and errors, import preview, export, id / slot collisions, starter library. Pairs with [docs/schemas/session-pack.schema.json](docs/schemas/session-pack.schema.json) (generated; `pnpm run check:session-pack-schema`) |
| [docs/collab.md](docs/collab.md) | Collaboration (#1597): the project as a Yjs document — subsystem maps, the lossless `SavedSongData` codec, ProjectStore v2's `doc.ylog`, the BroadcastChannel provider, `?collab=local`; stores bound to the doc, per-editor undo and the history panel (P2); rooms between machines, `?collab=webrtc`: protocol, threat model, presence, playing in time (P3) |
| [docs/arrangement.md](docs/arrangement.md) | Arrangement timeline: clips, linear player, Song Mode projection, v5 schema, capture |
| [docs/audio-tracks.md](docs/audio-tracks.md) | Audio tracks (#1629): audio clips on the arrangement (schema v6), the content-addressed media store, drag-and-drop import, the streamed clip player worklet, patch sockets, audio-track stems |
| [docs/set-mode.md](docs/set-mode.md) | SET mode (#1818): several saved songs in one mix: the set file, named project copies, layout and transition times, the panel; what is not built yet |
| [docs/stage.md](docs/stage.md) | STAGE and the video export: the timeline, scenes, renderer, live clock, how it stands back for audio, flash limit, tests |
| [docs/audio-recording.md](docs/audio-recording.md) | Audio recording (#1498, #1812): the input picker and raw input constraints, the take ring and the OPFS WAV / RF64 writer, crash recovery, sampler REC; metronome and count-in, takes on the timeline with loop and punch, latency calibration, take lanes and comping, the browser support matrix |
| [docs/piano-roll.md](docs/piano-roll.md) | Piano roll: a view over `PartSequence.steps`, pure edits through the pattern handlers, WebGPU / Canvas2D quad renderer, keyboard + screen reader |
| [docs/note-fx.md](docs/note-fx.md) | Note FX chain (arp / ratchet / chord / euclid / humanize): pure steps → events, identical live and offline, automation, freeze to pattern |
| [docs/PERFORMANCE_BUDGET.md](docs/PERFORMANCE_BUDGET.md) | Audio-thread budget, auto-degrade order, offline 303 metrics |
| [docs/adr/0001-wam2-host.md](docs/adr/0001-wam2-host.md) | WAM2 host Phase A: SDK pin, allowlist, CSP, integrity, lifecycle |
| [docs/adr/0002-collab-transport.md](docs/adr/0002-collab-transport.md) | Collaboration between machines: why an in-repo WebRTC provider, how signalling is run, STUN/TURN |
| [docs/adr/0003-video-muxer.md](docs/adr/0003-video-muxer.md) | Video export: why a small in-repo MP4 writer, and what it does |

---

## `docs/audio-engine/`

| File | Description |
|------|-------------|
| [audio-runtime.md](docs/audio-engine/audio-runtime.md) | AudioRuntime: the one live AudioContext owner, `ensureRunning` gesture rule, `loadWorkletModule` registry, offline exception, how to add a worklet (#1596 P1) |
| [HARMONIZER_IMPLEMENTATION.md](docs/audio-engine/HARMONIZER_IMPLEMENTATION.md) | Vocal harmonizer engine design |
| [JC303_STACK_OVERFLOW_FIX.md](docs/audio-engine/JC303_STACK_OVERFLOW_FIX.md) | JC-303 WASM stack overflow fix |
| [303-voices.md](docs/audio-engine/303-voices.md) | Selectable TB-303 voice catalog, WASM registry, migration, and tests |
| [openrb338-voice.md](docs/audio-engine/openrb338-voice.md) | openrb-338 Vintage / 2.0 voices: optional GPL-3.0-only Rust→WASM module (`openrb338/`, bit-exact at 44.1 kHz), its ABI, verification, divergences and integration plan, stub + stock fallback, RBS `tb303Voice`, licence decision |
| [openrb338-licensing.md](docs/audio-engine/openrb338-licensing.md) | openrb-338 licence decision: GPL-3.0-only vs Hyphon, what may and may not ship, options (optional module, GPL build flavour, bring-your-own, clean-room) and the recommended strategy |
| [303-render-vs-live.md](docs/audio-engine/303-render-vs-live.md) | Rendered vs live 303 parts (#1773): how live plays a part, the gaps the stems / ai-song:render / preview had (rests fell back, offline glide, drive, lane hold), the live-event-path parity harness, what still differs |
| [303-voice-comparison.md](docs/audio-engine/303-voice-comparison.md) | 303 voice comparison harness (`pnpm run compare:303`): renders RBS patterns through every registered 303 voice offline (native C++, TS ports, openrb-338 wasm), null test + spectral difference + overlays, results on real ReBirth songs and what they mean for the openrb-338 priority |
| [openrb338-drums-spike.md](docs/audio-engine/openrb338-drums-spike.md) | Spike: porting openrb-338's TR-808 / TR-909 sample engines (sample loading, voice allocation, timing, measured sample sizes, estimated WASM size, licence/asset notes, recommendation: defer, then engine-only with user-supplied kit) |
| [openrb-lowpass.md](docs/audio-engine/openrb-lowpass.md) | Patch-bay low-pass filter modes: standard (RBJ) vs openrb / ReBirth PCF low-pass (bit-exact table path from `openrb338.wasm`, opt-in), live A/B switch, Hz/Q mapping, floating-point matching expectations |
| [303-gpu-highfid.md](docs/audio-engine/303-gpu-highfid.md) | High-fid 303 architecture, enablement, fallback, FAQ & roadmap (epic #972 / Phase-6) |
| [303-authenticity-gaps.md](docs/audio-engine/303-authenticity-gaps.md) | Phase-0 TB-303 authenticity gap audit, thresholds, and baseline links (epic #972) |
| [303-A-B-checklist.md](docs/audio-engine/303-A-B-checklist.md) | Manual + automated high-fid A/B checklist (Phase-5) |
| [303-baseline/](docs/audio-engine/303-baseline/) | Canonical-pattern engine baseline WAVs + hardware capture protocol |
| [303-baseline-spectra/](docs/audio-engine/303-baseline-spectra/) | Spectrogram PNGs and RMS/band metrics for Phase-0 baselines |
| [jc303-prophecy.md](docs/audio-engine/jc303-prophecy.md) | Open303/JC303 switching and Prophecy routing |
| [drumkit.md](docs/audio-engine/drumkit.md) | Analog 808/909 drum kit WASM worklet, C handles, Web Audio fallback |
| [dwgs-oscillator.md](docs/audio-engine/dwgs-oscillator.md) | DWGS (`dwgs-*`, #1666): what the mode is (Korg's Digital Waveform Generator System, recovered from its orphan panel art), the 17 waves and their harmonic recipes, exact additive band-limiting, measured cost, fallback |
| [macro-voices.md](docs/audio-engine/macro-voices.md) | Macro engine family: 24 Plaits models (MIT), 8-voice polyphony, 48 kHz + resampler, denormal guards, fallback, offline render, presets, measurements |
| [master-pcf.md](docs/audio-engine/master-pcf.md) | Master-bus ReBirth PCF: graph insertion point, live/offline automation, RBS lanes |
| [pcf-node.md](docs/audio-engine/pcf-node.md) | PCF as a patch-bay node: placeable PCF inserts, live knobs / pattern / mode panel, master-lane following, openrb mode on a PCF, offline |
| [master-loudness.md](docs/audio-engine/master-loudness.md) | Master true-peak limiter + BS.1770 LUFS metering (graph placement, accuracy, export) |
| [mixer.md](docs/audio-engine/mixer.md) | Mixer channel strips (#1796): 4-band EQ, fader, pan, sends; neutral strips left out of the graph, drum split, automation, offline parity, schema v7 |
| [patch-bay.md](docs/audio-engine/patch-bay.md) | User-editable audio routing: patch model, live editing, persistence, safety |
| [offline-graph.md](docs/audio-engine/offline-graph.md) | Offline render of the live patch: freeze / stems / AI preview, export sample rate, WAM2 freeze contract |
| [jc303-fix-plan.md](docs/audio-engine/jc303-fix-plan.md) | JC-303 WASM fix plan |
| [jc303-technical-analysis.md](docs/audio-engine/jc303-technical-analysis.md) | JC-303 build/stack technical analysis |
| [pattern-length-meter.md](docs/audio-engine/pattern-length-meter.md) | Pattern length, time signature, per-track loop lengths (polyrhythm) and swing: data model, clock, units |
| [PLAYBACK_STABILITY.md](docs/audio-engine/PLAYBACK_STABILITY.md) | Song-mode playback jitter thresholds and stress tests |
| [MULTISAMPLE_GENERATOR_DESIGN.md](docs/audio-engine/MULTISAMPLE_GENERATOR_DESIGN.md) | Multisample generator design |
| [MULTISAMPLE_IMPLEMENTATION_SUMMARY.md](docs/audio-engine/MULTISAMPLE_IMPLEMENTATION_SUMMARY.md) | Multisample implementation summary |
| [OPEN303_FALLBACK_MODES.md](docs/audio-engine/OPEN303_FALLBACK_MODES.md) | Open303 fallback synthesis modes |
| [OPEN303_STACK_OVERFLOW_FIX.md](docs/audio-engine/OPEN303_STACK_OVERFLOW_FIX.md) | Open303 C++ stack overflow fix |
| [OPENMP_IMPLEMENTATION.md](docs/audio-engine/OPENMP_IMPLEMENTATION.md) | OpenMP threading for Emscripten |
| [OFFLINE_303_OVERSAMPLE.md](docs/audio-engine/OFFLINE_303_OVERSAMPLE.md) | Phase-1 offline 303 oversampling + worker pool |
| [HIGHFID_CPU_303.md](docs/audio-engine/HIGHFID_CPU_303.md) | Phase-2 diode-ladder highfid-cpu offline reference |
| [GPU_HIGHFID_303.md](docs/audio-engine/GPU_HIGHFID_303.md) | Phase-3 WGSL gpu-highfid offline authenticity tier |
| [webgpu-session.md](docs/audio-engine/webgpu-session.md) | Session WebGPU probe: one device, power preference, device-loss recovery, canvas helper, graphics quality and pixel ratio, HUD hard-fail, WebGL viz deferred (#1105, #1345, #1795) |
| [OPENMP_RUBBERBAND_PATCHES.md](docs/audio-engine/OPENMP_RUBBERBAND_PATCHES.md) | Rubberband OpenMP patches |
| [RBS_IMPORT_PIPELINE.md](docs/audio-engine/RBS_IMPORT_PIPELINE.md) | RBS import pipeline documentation |
| [RUBBERBAND_ANALYSIS.md](docs/audio-engine/RUBBERBAND_ANALYSIS.md) | Rubberband library integration analysis |
| [RUBBERBAND_DESIGN.md](docs/audio-engine/RUBBERBAND_DESIGN.md) | Rubberband architectural design |
| [RUBBERBAND_ENHANCEMENT_PLAN.md](docs/audio-engine/RUBBERBAND_ENHANCEMENT_PLAN.md) | Rubberband enhancement plan (sections 1–10) |
| [RUBBERBAND_INTEGRATION_GUIDE.md](docs/audio-engine/RUBBERBAND_INTEGRATION_GUIDE.md) | Rubberband user/integration guide |
| [SUSTAIN_PROCESSOR_RUBBERBAND_GUIDE.md](docs/audio-engine/SUSTAIN_PROCESSOR_RUBBERBAND_GUIDE.md) | Sustain-processor + Rubberband worklet guide |

---

## `docs/ui/`

| File | Description |
|------|-------------|
| [VISUAL_STYLE_GUIDE.md](docs/ui/VISUAL_STYLE_GUIDE.md) | Design tokens, bevels, LEDs, typography |
| [CHASSIS.md](docs/ui/CHASSIS.md) | Expandable white hardware chassis (`?chassis=white`): tokens, container modes, knob caps, panel art |
| [HELP_DISCOVERY.md](docs/ui/HELP_DISCOVERY.md) | In-app help, tooltips, what's-new banner |
| [MOBILE_UX.md](docs/ui/MOBILE_UX.md) | Mobile layout and touch UX notes |
| [HOLOGRAPHIC_KNOBS.md](docs/ui/HOLOGRAPHIC_KNOBS.md) | Holographic 3D knob implementation |
| [HOLOGRAPHIC_USER_GUIDE.md](docs/ui/HOLOGRAPHIC_USER_GUIDE.md) | User guide for holographic knobs |
| [HOLOGRAPHIC_COMPARISON.md](docs/ui/HOLOGRAPHIC_COMPARISON.md) | Holographic vs flat knob comparison |
| [IMPLEMENTATION_SUMMARY_3D_KNOBS.md](docs/ui/IMPLEMENTATION_SUMMARY_3D_KNOBS.md) | 3D knob implementation summary |
| [kbd-plan.md](docs/ui/kbd-plan.md) | Keyboard input planning |
| [live-kbd-plan.md](docs/ui/live-kbd-plan.md) | Live on-screen keyboard plan |
| [progress-bar-design.md](docs/ui/progress-bar-design.md) | Progress bar design spec |
| [progress-bar-critique.md](docs/ui/progress-bar-critique.md) | Progress bar UX critique |
| [programmatic_composer.md](docs/ui/programmatic_composer.md) | Programmatic composition interface notes |

---

## `docs/tts/`

| File | Description |
|------|-------------|
| [TTS_DEPLOYMENT.md](docs/tts/TTS_DEPLOYMENT.md) | TTS deployment, assets, troubleshooting |
| [TTS_IMPLEMENTATION_SUMMARY.md](docs/tts/TTS_IMPLEMENTATION_SUMMARY.md) | Per-bank TTS implementation |
| [TTS_PER_BANK_VERIFICATION.md](docs/tts/TTS_PER_BANK_VERIFICATION.md) | Manual per-bank TTS testing |
| [TTS_LEVELS.md](docs/tts/TTS_LEVELS.md) | TTS bank loudness vs 303 / drums, level compensation |
| [TTS_VISUAL_GUIDE.md](docs/tts/TTS_VISUAL_GUIDE.md) | TTS voice designer visual guide |
| [VOCAL_WORKSTATION_PLAN.md](docs/tts/VOCAL_WORKSTATION_PLAN.md) | Vocal workstation feature plan |

---

## `docs/wasm/`

| File | Description |
|------|-------------|
| [BUILD_NOTES.md](docs/wasm/BUILD_NOTES.md) | WASM build configuration, command layers, memory budgets |
| [VOICE_CORE.md](docs/wasm/VOICE_CORE.md) | Shared native voice core: sample-accurate events, O(1) handles, real-time rules, porting checklist (#1344) |
| [native-artifacts.schema.json](docs/schemas/native-artifacts.schema.json) | Schema for generated `dist/native-artifacts.json` |

---

## `docs/deployment/`

| File | Description |
|------|-------------|
| [CLOUD_API_VERIFICATION.md](docs/deployment/CLOUD_API_VERIFICATION.md) | Cloud storage REST API verification |
| [DEPLOYMENT_CONFIG.md](docs/deployment/DEPLOYMENT_CONFIG.md) | Server and SFTP deployment config |

---

## `docs/refactoring/`

| File | Description |
|------|-------------|
| [APP_REFACTORING_SUMMARY.md](docs/refactoring/APP_REFACTORING_SUMMARY.md) | App.tsx extraction refactor summary |
| [PERFORMANCE_MIGRATION_STRATEGY.md](docs/refactoring/PERFORMANCE_MIGRATION_STRATEGY.md) | WebGPU/WASM performance migration |
| [module-size-budget.md](docs/refactoring/module-size-budget.md) | Module size budget: tracked hot-module status, merge-artifact gate, remaining over-budget inventory |
| [REFACTORING_SUMMARY.md](docs/refactoring/REFACTORING_SUMMARY.md) | General refactoring notes |
| [SECTIONS_3_4_SUMMARY.md](docs/refactoring/SECTIONS_3_4_SUMMARY.md) | Rubberband sections 3 & 4 summary |
| [streamlining.md](docs/refactoring/streamlining.md) | Build and dev workflow streamlining |

---

## `docs/archive/` — historical (not maintained)

Completed sprints, stale planning scratch, and session transcripts. **Not** indexed for day-to-day work.

| File | Description |
|------|-------------|
| [IMPLEMENTATION_COMPLETE.md](docs/archive/IMPLEMENTATION_COMPLETE.md) | OpenMP / Rubberband sprint completion |
| [IMPLEMENTATION_SUMMARY.md](docs/archive/IMPLEMENTATION_SUMMARY.md) | Historical implementation snapshot |
| [INTEGRATION_SUMMARY.md](docs/archive/INTEGRATION_SUMMARY.md) | TTS integration details (historical) |
| [PR_SUMMARY.md](docs/archive/PR_SUMMARY.md) | Holographic knobs PR summary |
| [work_jan26.md](docs/archive/work_jan26.md) | January 26 work log |
| [plan2.md](docs/archive/plan2.md) | Formant envelope planning scratch (archived) |
| [sample_slicing_plan.md](docs/archive/sample_slicing_plan.md) | Note that custom sample slicing shipped (was `docs/plan.md`) |
| [test_plan.md](docs/archive/test_plan.md) | Formant filter test planning scratch |
| [test_plan2.md](docs/archive/test_plan2.md) | Formant envelope test planning scratch |
| [lfo_sync_plan.md](docs/archive/lfo_sync_plan.md) | LFO sync feature planning scratch |
| [grok.md](docs/archive/grok.md) | Grok assistant guide (superseded by AGENTS.md) |
| [copilot-session-4c69e623-….md](docs/archive/copilot-session-4c69e623-937a-417f-a6f2-f94dc628f01f.md) | Copilot session transcript |
| *(removed)* `agent_plan.md` | Parse-error-era agent scratch (deleted; recover via git history) |

---

## Build & test (quick reference)

Detailed commands live in [AGENTS.md](AGENTS.md).

```bash
pnpm install --frozen-lockfile
pnpm run dev              # Full native rebuild + Vite
pnpm run dev:fast         # Preflight + Vite (no native compile when hashes match)
pnpm test                 # Vitest
pnpm run lint
npx tsc -b
pnpm run build            # build:release (native + web, no JS source maps)
```

---

## Notes for agents

- **Entry point:** this file (`DOCS.md`), then [AGENTS.md](AGENTS.md) for build boundaries and pitfalls.
- **Four Worlds:** never mix AssemblyScript, Rust, Emscripten, and JC-303 toolchains (see AGENTS.md).
- **COOP/COEP:** required for threaded WASM (`SharedArrayBuffer`).
