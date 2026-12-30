# BUILD_HEALTH.md — web_sequencer pipeline hygiene pass

> **Current state (2026-12-30).** This file is a dated log; the sections below
> "What a merge needs" describe the tree on their own dates. Today:
> - **`ci.yml`:** no job is informational any more. `Lint (strict)` blocks, with its four
>   rules at 0. The unit tier's two intermittent failures (a stuck MIDI note, the app
>   mount) were product bugs and are fixed.
> - **`Playwright E2E`** was red on every push to `main` up to `a6e02fb`. The causes and
>   fixes are in "2026-12-30 E2E: the last red tests" below. Three green pushes in a row
>   (#1811, #1823) are still to be seen, and `E2E summary` is still to be made a required
>   check.
> - **Owed from closed issues:** STAGE HDR has not been seen on a real HDR display and
>   its MSAA cost is not measured on a real GPU (#1814, merged as #1826).
> - **Emscripten pin: 6.0.13**, recorded in `emscripten/toolchain.json` and nowhere
>   else. Every em++ script refuses any other `emcc` (`emscripten/toolchain_env.sh`),
>   and every CI workflow reads the same field.
> - **Rust is part of the default build and CI.** `build:native` builds the `rust-*` and
>   `dwgs-*` voices (#1664, #1666), and `build:release` also builds `openrb338.wasm`
>   (GPL-3.0-only), which the default bundle ships. Each crate pins its toolchain.
> - **WASM artifacts are build output, not committed** (only the export maps are).
>   `pnpm run build:native` rebuilds every world.
> - **Every module an AudioWorklet loads has fixed memory and no exceptions**
>   (`docs/wasm/BUILD_NOTES.md#fixed-voice-memory`, `#rubberband-fixed-memory`).

## What a merge needs

| Check (name in GitHub) | Workflow | What it proves |
|---|---|---|
| `Source Integrity (fail-fast)` | `ci.yml` | `tsc -b` |
| `Lint` | `ci.yml` | `pnpm lint` and the lint ratchet |
| `Lint (strict)` | `ci.yml` | the four gradual type-safety rules on the whole tree |
| `Unit tests (Vitest)` | `ci.yml` | the unit tier, no WASM build |
| `Integration + native tests` | `ci.yml` | native build, export map, bundle budgets, integration tier, offline 303 |
| `Budget ratchet (dist-budget.json raises need their own PR)` | `ci.yml` | pull requests only |
| `E2E summary` | `playwright-e2e.yml` | every Playwright test, three browsers, on the release build |

Require all of them on `main` (repository settings, Branches). Require every `ci.yml`
job, not only the later ones: a job skipped because an earlier one failed counts as
passed. Not required: the perf tier and the single `E2E (…)` jobs (`E2E summary`
covers them, and their names change with the shard matrix).

### How E2E runs

`Build` makes the release bundle once; nine `E2E (…)` jobs download it and test it, one
Playwright worker each; `E2E summary` merges their reports into `playwright-report` and
`visual-report` and fails if a job failed or was cancelled, or if a test that
`playwright test --list` names is in no report. The two STAGE specs have a job each:
Playwright runs them last, so `--shard` alone would put them in one shard. To change the
split, edit the matrix; the summary job catches a test that falls between shards.

**Date:** 2026-06-01  **Branch:** `claude/gallant-carson-8737B`  **Mode:** verification only (no source changes)
**Environment:** ephemeral CI-like container (Node 22, pnpm 11, cargo 1.94). **Not** a full build host.

---

## 1. Build status & timings

| Stage | Result | Time | Notes |
|---|---|---|---|
| `tsc -b` | ✅ pass (0 errors) | ~17s | |
| `vite build` | ✅ pass | ~33.7s | 734 modules; built from **committed** WASM artifacts |
| **Full `npm run build`** | ❌ **not reproducible here** | — | blocked at `build:emcc`, `build:wasm:jc303`, `optimize` |

**The full clean build cannot complete in a vanilla container.** Missing toolchain:
- `emcc` (Emscripten) — required by `build:emcc` and `build:wasm:jc303` (`tools/build_jc303_omp.sh`). **Genuinely absent** (not an npm dep).
- ~~`wasm-opt` (binaryen) **and** `wasmedge` — required by `tools/optimize.sh`~~ — *superseded 2026-10-14: `tools/optimize.sh` is deleted; the pinned emsdk's in-band `wasm-opt` runs at the `-O3` link.*
- ~~`bench:wasm:rust` (`wasm-pack`) needs network to fetch crates.~~ — *superseded by #1664: `build:wasm:rust` builds `public/rust_osc.wasm` with plain `cargo` (no dependencies, no crates to fetch); it needs `rustup target add wasm32-unknown-unknown` and is part of `build:native`.*
- `asc` is fine via `node_modules`. `wasm-pack` is no longer an npm dependency (see docs/deployment/RELEASE_BUILD.md).

The repo **commits prebuilt WASM** (`src/wasm/*.wasm`, `public/*.wasm`), which is why `vite build` succeeds despite the missing compilers — but it also **masks** that the WASM stages are unreproducible without a documented/pinned toolchain.

## 2. WASM asset status (dist/)

| Asset | Location in dist/ | Hashed? | Real or stub |
|---|---|---|---|
| oscillators / audioExport / xmExport (AssemblyScript) | `dist/assets/*-<hash>.wasm` | ✅ content-hashed | real |
| ONNX runtime `ort-wasm-simd-threaded.jsep` | `dist/assets/*-<hash>.wasm` (**23.8 MB**) | ✅ content-hashed | real |
| **jc303 / Open303** (`jc303.wasm`, `jc303-single.wasm` 69 KB, `jc303-threaded.wasm` 83 KB) | `dist/` root (from `public/`) | ⚠️ **NOT hashed** | ✅ **real, not a stub** (69–83 KB) |
| `hyphon_native.wasm` (Emscripten, 1.38 MB), `rubberband.wasm` (431 KB) | `dist/` root (from `public/`) | ⚠️ not hashed | real |

- **jc303 stub check: PASS** — the 69 KB/83 KB sizes confirm a real Open303 build, not a stub fallback.
- **Regression vs. plan history:** the weekly-plan Done note claimed jc303 WASM was "promoted to a Vite content-hashed asset." In the current `dist/` it is served **un-hashed from `public/`**. Cache-busting on redeploy therefore relies on the fixed path, not a content hash → **stale-cache risk** for jc303 after a redeploy. The hashing that did land applies to the **AssemblyScript** wasm, not jc303. Recommend confirming whether un-hashed jc303 is intended.
- `public/rust-wasm/` is gone (#1294). The `rust-*` family returned in #1664 as `public/rust_osc.wasm` (un-hashed, `dist/` root, like `rubberband.wasm`), loaded into one AudioWorklet per voice.

## 3. Boot status (static serve)

- `vite preview` → **HTTP 200**, `index.html` 1741 B. ✅
- `index.html` uses **relative asset paths** (`./assets/index-*.js`) — `vite.config.ts base:"./"` is correct for a `/hyphon/` subdirectory deploy. ✅
- **Runtime external deps loaded from CDNs** in `index.html`: Pyodide (`cdn.jsdelivr.net/pyodide/v0.26.1`) and Google Fonts. If the host or user network blocks these, the Pyodide DSP/drums fallback and fonts break. ⚠️
- **NOT verifiable headless** (no real browser): WebGPU knob render on first paint, AudioContext init, actual Pyodide load. These need a real-browser/Playwright pass.

## 4. Deploy target — [VERIFY] gap RESOLVED

From `deploy.py`:
- Flow: zip `dist/` → `POST https://storage.noahcohn.com/api/deploy/web-sequencer/bundle` (Contabo VPS) → server extracts into remote folder **`hyphon`**.
- `deploy.py main()` prints the target as **`test.1ink.us/hyphon`**. PROJECT CONTEXT lists the live URL as `go.1ink.us/hyphon` — **discrepancy (`test` vs `go`)**; confirm which is canonical.
- Legacy `deploy_old.py` used direct SFTP + a separate `wasm.noahcohn.com` upload for JC-303 assets; the new path drops that (per docstring, deploy those independently if needed).
- The zip excludes `.git`/`node_modules`/`__pycache__` and (as of the rewrite) `.map` files → current upload is **~11 MB / 56 files**, dominated by the ONNX wasm. `--include-sourcemaps` restores the old ~36 MB behavior.

## 5. Lint & dependency audit

- `eslint .` → ✅ **clean (0 problems)**.
- `pnpm audit --prod` → **10 vulnerabilities (1 critical, 4 high, 5 moderate)** — **all in `protobufjs`**, transitive via **`onnxruntime-web`** (installed 7.5.4). Critical = arbitrary code execution; patched in `protobufjs >=7.5.8`. Real-world exposure is limited (the attack surface is parsing a malicious ONNX/protobuf model, and models ship from the app's own bundle), but it should be remediated via a `pnpm.overrides` bump of `protobufjs` to `>=7.5.8` or an `onnxruntime-web` upgrade.
- `npm audit` does not work (project is pnpm; no `package-lock.json`).

---

## Top fragilities

1. **🔴 SECURITY — deploy credential.** *In-code fallback removed:* `deploy.py` was found missing from the working tree and from git history entirely, and has been rewritten to read `DEPLOY_TOKEN` from the environment only, failing closed when unset. **The previously-reported hardcoded token must still be rotated on the VPS** — assume it is compromised. Remaining action is on the server side.

2. **🟠 Build is not reproducible / source maps shipped.** (a) No pinned toolchain or Dockerfile for `emcc` + `binaryen` + `wasmedge`; the build only works because prebuilt WASM is committed. *(Superseded: the emsdk pin lives in `emscripten/toolchain.json`; binaryen / wasmedge are no longer needed.)* (b) `dist/` ships **~6 MB of `.map` files** (incl. `Studio3D-*.js.map` 4 MB, `index-*.js.map` 1.28 MB) which still get generated. *Partly mitigated:* `deploy.py` now excludes `.map` files from the upload by default (bundle ~11 MB, down from ~36 MB), so they are no longer published. They are still built — set `build.sourcemap: false` (or `'hidden'`) in `vite.config.ts:43` to stop producing them.

3. **🟠 protobufjs vulns via onnxruntime-web** (1 critical / 4 high) — bump `protobufjs >=7.5.8` via `pnpm.overrides`.

### Secondary hygiene
- **5 committed `.orig` merge artifacts** in `src/`: `MainSequencer.tsx.orig`, `useAudioEngine.ts.orig`, `useAppState.tsx.orig`, `audioEngine/audioPlayback.ts.orig`, `engines/rubberband/PhonemeAligner.ts.orig`. Not imported (build-safe) but should be deleted.
- **Large bundles**: `index` 2.04 MB, `Studio3D` 1.24 MB — consider `manualChunks` / lazy-loading Studio3D.
- **Build-time warnings**: `rubberband-lib.wasm` resolved at runtime via `new URL` (verify the file name matches `public/rubberband.wasm`); `fs` externalized in `src/utils/xm_save_lib/xmWriter.ts` (Node API in browser code); `CloudStorage.ts` mixed static+dynamic import defeats code-splitting; browserslist DB 6 months stale.
- `rust-audio/` produces `public/rust_osc.wasm` (#1664).
- `emscripten/cpp_osc.cpp` produces `public/cpp_osc.wasm` (#1665) and its scalar twin `public/cpp_osc_scalar.wasm` (#1667), its own `cpp-osc` world — not part of `hyphon_native`.
- `dwgs-audio/` produces `public/dwgs_osc.wasm` (#1666), its own `dwgs-osc` world (cargo).

## Explicitly NOT verified
- Real-browser boot: WebGPU knob render, AudioContext init, Pyodide load (headless container — needs Playwright/manual).
- Live deploy (dry-run only; no upload performed).
- Full WASM recompilation (emcc/binaryen/wasmedge absent; verified the committed artifacts bundle correctly instead). *(2026-06-01 only; see the current-state note at the top.)*

---

## 2026-10-13 — CI green + live-issue triage (branch `fix/ci-green-2026-10-12`)

Baseline: `main` `242750b`. `tsc -b` clean; `lint:ratchet` failed `no-explicit-any` 297→298 and `no-unsafe-member-access` 447→448 (both `artifact-detector-processor.ts:286`); `Test Performance` red 7/7 on a missing `public/rubberband.wasm`.

- **Lint ratchet:** typed delete (`Record<string, number>`), ratchet OK, baseline unchanged. `test:unit` 245 files / 2128 tests pass.
- **Perf tier:** `test-perf.yml` now installs emsdk 3.1.51 and builds `rubberband.wasm` (cached). Local run with emcc 3.1.51: `test:perf` 7 files / 38 tests pass, `perf-summary.json` written. The perf tier still builds real WASM — no stub (`docs/PERFORMANCE_BUDGET.md`).
- **Fresh dist:** `vendor:pyodide` + `build:release:changed` (all 8 native worlds matched their stamps) → `check-release-dist` OK, entry JS 256,189 / 262,000 B brotli. A dist without `dist/pyodide/` only *warns* in the gate and boots to a disabled button — still the case.
- **Toolchain note:** the dev VM's `/root/emsdk` has emcc 6.0.6, not the CI pin 3.1.51. The rubberband build was verified with a separate 3.1.51 install (build script sources `$HOME/emsdk`).
- **Live site:** `test.1ink.us/hyphon` `Last-Modified` 2026-06-15; `go.1ink.us/hyphon` 2026-03-06. Nothing merged since June has been deployed.
- **Triage (`tests/live-issue-triage.spec.ts`, Chromium/Firefox/WebKit):** #1389, #1390, #1391, #1392, #1393 do not reproduce. #1396 reproduced (splash gated on `'gpu' in navigator`, not on an adapter) and is fixed. #1395 reproduces in part (REC dots over the oscillator selector at 1280×720) and is left failing on purpose. #1394 is the cloud host's TLS (`https://storage.noahcohn.com:8000/` → `ERR_SSL_PROTOCOL_ERROR`); #1397 is a feature request.
- **Seen in passing, not in the nine issues:** `Failed to load ./assets/saw.wav / square.wav EncodingError: Unable to decode audio data`, and `Supertonic Init Failed: Unexpected token '<'` (a model fetch is getting an HTML page) on the preview build.
- **CI E2E on the PR (run 38359994310):** 85 passed / 5 failed. #1395 failed on all three browsers (expected). Headless **Firefox on CI also fails #1389** — transport step stays `-1` and no step highlight appears — which matches open issue #1372 (the AudioContext clock does not run in headless CI Firefox); Chromium and WebKit advance. Locally Firefox advanced. #1390 failed on Firefox only because of the harness (see next bullet) and was reworked.
- **E2E harness notes:** Firefox's SVG hit-testing releases a live-keyboard key held near its bottom edge (the pressed face shifts 3 px away from the pointer; press at 85% height never holds, 70% holds, 50% flickers) — observed, not investigated, minor; the #1390 test dispatches mousedown/mouseup on the key instead of driving `page.mouse`.
- **E2E harness notes (continued):** the live keyboard keys sit in an `aria-hidden` SVG (role queries can't see them); WebKit returns `""` for `innerText` on `role=status`; WebKit's boot is occasionally flaky on its first attempt (passes on the project's configured retry).

## 2026-10-14 — native toolchain modernisation (Part A, branch `chore/toolchain-modernise`)

Supersedes the toolchain notes above: the emsdk pin is **6.0.9** (since bumped to **6.0.13**; `emscripten/toolchain.json` is the record), in `emscripten/toolchain.json` only, and every em++ script fails on any other `emcc` (`emscripten/toolchain_env.sh`). `tools/optimize.sh` (and its `wasm-opt` / `wasmedge` requirement) is deleted — the `-O3 -flto` link runs the pinned emsdk's own `wasm-opt`. Details, sizes and the render-parity result: `docs/wasm/BUILD_NOTES.md#toolchain-pin`.

- `pnpm run build:native` on 6.0.9: all 9 worlds rebuild. `test:native` passes; `test:unit` and `test:integration` (`HYPHON_REQUIRE_NATIVE=1`) pass against the 6.0.9 artifacts.
- Rubber Band on 6.x needed `HEAPF32` / `HEAPF64` in `EXPORTED_RUNTIME_METHODS`; without them `nativeVocalFx` / `phonemeElasticity` fail ("Rubber Band glue does not expose HEAPF32").
- Debug profile on 6.x: the glue wraps exports in `createExportWrapper(...)`; both export-map parsers now accept it (it extracted 0 exports before).


## 2026-10-19 whole-stack run

Run 2026-10-20 (UTC) in a fresh cloud container, Node 22.22.0, pnpm 12.3.4. **Base: `origin/main` `3dee74a`**, not a CI-green fix branch: `pnpm exec tsc -b --pretty false` exits **2** on `main` (the same 7 errors the 10-19 Fix First listed: `nativeVoiceProcessor.ts` ×5 TS7053, `rubberbandProcessor.fxBackend.test.ts` ×2 TS2416), and there is no `fix/ci-green-2026-10-19` branch on the remote (only `fix/ci-green-2026-10-12`). No application code was changed.

### 1. Toolchain

| Command | Outcome |
|---|---|
| `git submodule update --init --recursive` | exit 0, 14.6 s (`jc303_wasm`, `third_party/eurorack` + nested, `third_party/stmlib`) |
| `emcc --version` | none on PATH → installed the pin into `$HOME/emsdk` (`./emsdk install 6.0.9 && ./emsdk activate 6.0.9`): `emcc … 6.0.9 (4e42238…)`, matches `emscripten/toolchain.json`. The build scripts report `Using Emscripten 6.0.9 (pin 6.0.9, from PATH)` |

### 2. Install + Pyodide

| Command | Outcome |
|---|---|
| `pnpm install --frozen-lockfile` | exit 0. (`wasm-pack` was removed from devDependencies in Release 1/5: its postinstall binary download failed on network-restricted machines. It is bench-only — `cargo install wasm-pack --locked`.) |
| `pnpm run vendor:pyodide` | exit 0, v0.26.1 + numpy / scipy / openblas → `public/pyodide/` 76 MB |

### 3. `pnpm run build`

**Exit 2 after 183 s.** Stage by stage:

| Stage | Outcome |
|---|---|
| `build:native` | ✅ all 9 worlds rebuilt (as-oscillators, as-freezer, as-fft, as-audioexport, as-xmexport, jc303, emcc, rubberband, mixbus). Warnings: em++ `-pthread + ALLOW_MEMORY_GROWTH may run non-wasm code slowly` ×3, clang++ `treating 'c' input as 'c++'` ×3, `wasm-opt: no passes specified` ×1 (mix bus). `mix_bus.wasm` check OK (no imports, fixed memory, ABI 1) |
| export-map check | ✅ `91 exports (54 required, 37 optional present)` |
| `tsc -b` | ❌ the 7 errors above. **The release build stops here** |

To exercise the rest of the pipeline the remaining stages were run by hand on the same tree:

| Stage | Outcome |
|---|---|
| `vite build` | ✅ 6.0 s. Warnings: `new URL("rubberband-lib.wasm", import.meta.url) doesn't exist at build time` (expected, resolved at runtime), `Some chunks are larger than 500 kB` (entry `index-*.js` 1,053,229 B raw) |
| `write-native-manifest.mjs` | ✅ |
| `check-release-dist.mjs` | ❌ **exit 1**: `AudioWorklet chunk(s) contain runtime import/export … assets/AgentBridge-*.js (import, export)`. **False positive.** `src/agent/liveCapture.ts` (#1467) keeps its recorder worklet as a source *string* and loads it from a Blob URL. The gate's `registerProcessor\s*\(` regex matches inside that string, so it classifies the whole `AgentBridge` chunk as a worklet. The real worklet chunks are self-contained. **With `tsc` fixed, every `pnpm run build` and every `deploy.py` (which re-runs the gate) still fails until the gate or `liveCapture.ts` changes** |

Sizes (measured by hand, since the gate exits before its budget table):

| Item | Value | Budget |
|---|---|---|
| `dist/` total | 105 MB, 95 files (`dist/pyodide/` 76 MB, `dist/assets/` 27 MB) | — |
| Largest worklet chunk | `rubberband-processor-*.js` 117,946 B raw / **33,049 B brotli** | 36,000 brotli ✅ |
| Entry chunk | 223,926 B brotli | 262,000 ✅ |
| `dist/assets/` excluding wasm | 827,813 B brotli | 890,000 ✅ |
| `hyphon_native.wasm` / `.st.wasm` | 358,066 / 344,510 B | 375,500 / 361,200 ✅ |

Tracked files the build dirtied: **`public/hyphon_wasm_export_map{,.st}.json` were not dirtied** (byte-identical after the rebuild). **`src/audio-worklets/rubberband-lib.js` was**: 50+/50−, made up of the `--pre-js` include path (`/root/web_sequencer-toolchain/…` → this checkout's path) and a reordering of the emitted `invoke_*` trampolines. Not committed.

### 4. `python deploy.py --dry-run`

- Plain `--dry-run`: **exit 1**. It re-runs the release gate, hits the false positive above, and stops (`not uploading`).
- `--dry-run --skip-checks`: **95 files, 31.9 MB archive**. `--include-sourcemaps` gives the same 31.9 MB, because the release build emits no maps (`HYPHON_SOURCEMAP` unset). A `HYPHON_SOURCEMAP=1` build zipped the same way: **34.9 MB** (42 `.map` files).
- **Target:** `deploy.py` no longer names `test.1ink.us` or `go.1ink.us`. It POSTs to `DEPLOY_ENDPOINT`, default `https://storage.noahcohn.com/api/deploy/web-sequencer/bundle`, and the server decides the folder. The 06-01 note above ("prints `test.1ink.us/hyphon`") is out of date. Which host serves the result is not visible from this repo.

### 5. Serve + Playwright (Chromium)

`pnpm exec vite preview --host 127.0.0.1 --port 5173 --strictPort`: COOP `same-origin`, COEP `require-corp`, and **`crossOriginIsolated === true`** in the page. The installed `@playwright/test` wants Chromium build 1200 and the container has 1194, so the runs used a throwaway config that only sets `executablePath: /opt/pw-browsers/chromium` (not committed).

| Spec | Result |
|---|---|
| `tests/drumkit-native.spec.ts` | ✅ 1/1 |
| `tests/live-issue-triage.spec.ts` | ✅ 7/7: #1389, #1390, #1391, #1392, #1393, #1395, #1396 all pass |
| `tests/deploy-smoke.spec.ts` | ⏭ skipped (it needs `DEPLOY_SMOKE_URL`). With `DEPLOY_SMOKE_URL=http://127.0.0.1:5173/`: ✅. With `DEPLOY_SMOKE_URL=https://test.1ink.us/hyphon/` (the live **June** build): ✅ too, so a green smoke after a deploy does not prove the new build is live; also check that `Last-Modified` changed |

Boot console (INITIALIZE SYSTEM → kick on step 1 → PLAY; `AudioContext` `running`):

```
[warning] Failed to create WebGPU Context Provider            (×3, expected: no GPU in sandbox)
[error]   [EngineFallback] webgpu: requested "webgpu" → JS fallback (requestAdapter() returned null …)   (expected)
[warning] [Hyphon Engine Warning] "webgpu" engine could not load …                                  (expected)
[warning] [BackendRegistry] oscillator backend fell back WebGPU → WASM OSC                          (expected)
[error]   Failed to load ./assets/saw.wav EncodingError: Unable to decode audio data                 FINDING
[error]   Failed to load ./assets/square.wav EncodingError: Unable to decode audio data              FINDING
[error]   ❌ Supertonic Init Failed: SyntaxError: Unexpected token '<', "<!doctype "... is not valid JSON   FINDING
```

No 404 on a worklet, no LinkError, no missing export. **Root cause of the three findings** (already noted on 10-13, not explained then): `public/assets/` is gitignored (`.gitignore:21 assets/`), but `engineLifecycle.ts:298` and `renderAudio.ts:168` fetch `./assets/{saw,square}.wav`, and `Supertonic.ts` fetches `assets/onnx/*` and `assets/voice_styles/*`. The repo ships `saw.wav` / `square.wav` at `public/` root. In a clean checkout those paths do not exist, and the preview server's SPA fallback answers them with `index.html`. On `test.1ink.us/hyphon/` all of them answer 200 (`audio/x-wav`, JSON), so production has the files, either from the owner's local `public/assets/` or left over on the server. **A dist built from a clean checkout is therefore not the dist that ships.** Before deploying, confirm that the owner's `public/assets/` is populated, or that the server keeps files the zip leaves out.

### 6. Live site (fetched 2026-10-20)

| URL | `Last-Modified` | COOP/COEP |
|---|---|---|
| `https://go.1ink.us/hyphon/index.html` | Fri, 06 Mar 2026 12:59:17 GMT | same-origin / require-corp |
| `https://test.1ink.us/hyphon/index.html` | Mon, 15 Jun 2026 06:53:49 GMT | same-origin / require-corp |

Unchanged. Not deployed (`DEPLOY_TOKEN` is the owner's).

### 7. For the owner

1. Make the build pass first. As of `3dee74a`, `pnpm run build` fails at `tsc` (7 errors), and with that fixed it fails at the release gate's `AgentBridge` false positive. `deploy.py` refuses the dist for the same reason unless given `--skip-checks`.
2. Then run `DEPLOY_TOKEN=… pnpm run deploy` from a checkout whose `public/assets/` holds `saw.wav`, `square.wav`, `onnx/` and `voice_styles/` (see §5).
3. Then run `DEPLOY_SMOKE_URL=https://test.1ink.us/hyphon/ pnpm exec playwright test tests/deploy-smoke.spec.ts`, and check that `curl -sI https://test.1ink.us/hyphon/index.html` shows a new `Last-Modified`. The smoke alone passes on the June build.
4. Issues #1389–#1397: **all nine are already closed** (owner, 2026-10-20 08:12–08:53Z), before any deploy reached the live site. The triage spec passes every check it has on `main` (#1389–#1393, #1395, #1396). #1394 is fixed in code by #1474 and #1397 by #1476. Neither is live until the deploy.
5. **`go` vs `test`:** `deploy.py` targets neither by name, only the storage endpoint. Every `test.1ink.us` reference is in tests (`deploy-smoke.spec.ts` default) and in `docs/weekly_plan.md`. AGENTS.md names no live host at all. The PROJECT CONTEXT's `go.1ink.us` is the older of the two (March) and is not what `deploy-smoke` checks. They disagree. Whichever is canonical should be written into `deploy.py`'s docstring and AGENTS.md › Deployment.

## 2026-10-26 Release gate, lint ratchet, Firefox clock

Branch `fix/firefox-matrix-2026-10-26` (issue #1492). Verified here: `tsc -b`, `pnpm run lint`, `pnpm run lint:ratchet`, `CI=true pnpm run test:unit` (306 files / 2797 tests passed), `pnpm run build:web`. **Not verified:** any Playwright spec, and a full `pnpm run build` — this session could not build `hyphon_native.wasm` because the `jc303_wasm` submodule was unavailable (see `.swarm-state.md`).

### Release gate classifies worklet chunks by entry

`scripts/check-release-dist.mjs` used to call a chunk an AudioWorklet chunk when its text matched `registerProcessor\s*\(`. `src/agent/liveCapture.ts` keeps its recorder worklet as a Blob-URL source string, so the `AgentBridge` UI chunk matched and failed the self-containment rule; #1468 hid the call with `globalThis['register' + 'Processor']`. The gate now takes the worklet entries from the `?worker&url` imports of `src/audio-worklets/**` and treats a dist chunk as a worklet when it is named `<module>-<hash>.js` and is not the `import()` pointer module (`new URL('<real chunk>', import.meta.url).href`). Self-containment, the "at least 8 worklets" count and the worklet size row use that set. Each entry chunk must also call `registerProcessor(`. The raw `.ts` in `addModule()` check is unchanged, and `liveCapture.ts` has its plain call back. On the current build the old regex flags `AgentBridge-*.js` and the new rule does not; a runtime `import` added to a real worklet chunk exits 1.

### Lint ratchet back to the 2026-10-18 baseline

| Rule | `origin/main` | now | `bff5811` target |
|---|---:|---:|---:|
| `no-explicit-any` | 283 | 274 | 274 |
| `no-unnecessary-type-assertion` | 116 | 109 | 111 |
| `no-unsafe-argument` | 108 | 105 | 106 |
| `no-unsafe-assignment` | 303 | 296 | 300 |
| `no-unsafe-call` | 150 | 147 | 147 |
| `no-unsafe-member-access` | 480 | 402 | 402 |
| `no-unsafe-return` | 29 | 25 | 27 |
| `no-unused-vars` | 425 | 417 | 420 |
| `require-await` | 67 | 65 | 65 |
| `unbound-method` | 41 | 37 | 39 |

No `eslint-disable`. Two raised sites remain in `src/importers/ai-song/automation.ts` (one `no-unsafe-argument`, one `no-unused-vars`); importers belong to another lane, so the counts above are met with fixes elsewhere. Clearing that file would lower the baseline further.

### Guards

- `.husky/pre-push` now ends with `pnpm run lint:ratchet`.
- `.github/workflows/lint-baseline-bank.yml` runs the ratchet on every push to `main`. If it fails with only "counts dropped" it runs `lint:ratchet:update` and opens a `chore(lint): bank ratchet gains from <sha>` PR from a `chore/lint-ratchet-bank-<sha>` branch, closing older bank PRs. A raised count, a missing baseline entry or an ESLint failure leaves `main` red and opens nothing. PRs made with the default `GITHUB_TOKEN` do not start CI; add a `LINT_BANK_TOKEN` secret if the bank PR should run checks.

### Firefox step clock

`InternalClockAdapter` now falls back to the existing main-thread timer when `clock-processor` posts no step within `STEP_LOOKAHEAD_MS` of `start`, logging through `logEngineFallback`. Unit-tested with a fake port that never answers. The Firefox playhead assertion in `tests/rbs-automation.spec.ts` is no longer skipped. Open: the Firefox voice profile (`hyphonNativeVariant.ts`), the REC-dot overlap (#1395) and the WebKit `session-launcher` crash need a browser run on a built `hyphon_native`.

## 2026-12-14 release gate

`scripts/check-release-dist.mjs` failed on `main` (31e26ca; the brief said b3ae7bf), so `deploy.py`, which re-runs it, refused the dist. Two PRs, deliberately separate: `fix/release-gate-2026-12-14` (code, tests, rows that only go down) and `chore/budget-rows-2026-12-14` (`dist-budget.json` and `docs/`, the raises). **The gate is green only with both applied**: the fix branch alone still fails `dist/assets` raw (checked against the same `dist/` with the fix branch's budget file); the budget branch alone still fails `rust_osc.wasm` (28,933 B against 21,900).

### What failed, and what was hiding behind it

The gate stops at the first failing block. Baseline `pnpm run build` reported two rows; a run against a throwaway copy of the budget with those two raised showed a third, in the brotli block that had never been reached:

| row | before | budget before | after | budget after | where |
|---|---:|---:|---:|---:|---|
| `native["rust_osc.wasm"]` | 28,933 | 21,900 | **12,950** | **13,600** (lowered) | fix |
| `dist/assets` raw (excl. `.wasm`) | 4,527,374 | 4,390,000 | 4,507,077 | **4,550,000** (raised) | fix recovers 20,297 B; budget raises |
| brotli `agent hook chunk` (AgentBridge) | 40,533 | 40,000 | 40,542 | **43,800** (raised) | budget |
| `native["cpp_osc_scalar.wasm"]` | 18,566 | 19,750 | 18,566 | **19,500** (lowered) | fix |
| `native["cpp_osc.wasm"]` | 28,169 | 29,100 | 28,169 | 29,100 (unchanged, 3.3% headroom) | — |

The agent hook chunk moved by 9 B between two builds of the same source (chunk-name hashes inside the brotli stream); both readings are under the new row. Every other row passed and is unchanged: entry 1,064,427 raw / 228,335 brotli, vendor-react 50,777, vendor-onnx 88,876, largest worklet 16,439, `dist/assets` brotli total 1,070,610 → 1,065,290, hyphon_native.wasm 357,084, .st.wasm 344,033, rubberband 400,710, mix_bus 918, dwgs_osc 32,039.

### Recovered

- **`rust_osc.wasm` −15,983 B (28,933 → 12,950).** Same rustc and flags, built per commit: #1672 20,842 (the budget note's figure, reproduced exactly) → #1709 23,152 → #1743 28,933. `twiggy` and a section parser show the `.data` segment at 16,745 B of the 28,933. The cause is one static: `Engine` holds four zero `[f32; 1024]` buffers (16,384 B), but `Engine::new()` is not all zero (`inv_sample_rate`, the biquad's `b0 = 1.0`), so rustc stored the struct, zeros included, in the file. The Engine now sits in a zeroed `MaybeUninit` (`.bss`, which wasm-ld does not store) and `engine()` seeds the three non-zero fields once, out of line (inlined into the 17 exports the seed cost +7.9 KB of code). No DSP, opt-level or SIMD change. The old (28,933 B) and new binaries were instantiated side by side and driven through every export (pre-`init` defaults, 4 shapes, per-sample and fixed frequency, SIMD and scalar, 3 filter kinds, distortion, 44.1 and 48 kHz, NaN rejections): 115 outputs, 0 bit differences. `cargo test` 37 pass, including a new test that pins the seeded memory to `Engine::new()` (checked by mutation). `tools/check_rust_osc_module.mjs` passes.
- **`dist/assets` −20,297 B.** `Offline303Renderer.worker` imported a two-line predicate from `WebGpu303Engine`, a main-thread WebGPU engine, which put `engineTelemetry/collector` (10.7 KB), `loadingProgressStore` (4.1), `engineDegradationStore` (3.0), React (0.9), the telemetry report and capability helpers and `log` into the worker: 34,483 → 14,219 B. The predicate moved to `src/engines/gpuHighFidModel.ts`, re-exported by `WebGpu303Engine`; a test fails if the worker imports the engine again.
- **cpp estimates replaced by measurements** (emcc 6.0.13, `pnpm run build:wasm:cpp`, identical bytes to `build:native`): 28,169 / 18,566 B against estimates of 27,773 / 18,757.
- **A flaky test made deterministic.** "gives up, with a reason, when the probe never answers" counted 100 `setImmediate` ticks while `WebAssembly.compile` finished off-thread. Five full `pnpm test` runs: 2 failed, both in `WamDistortion.test.ts` (the identical test; `WamFilter.test.ts:176` did not fail in those five, but failed under load like its twin: 7 of 12 runs of the two files with all four cores busy). `while (!result)` instead of a tick count: 12 of 12 under the same load; assertions unchanged. `WamDistortion.test.ts` was not on the task's allow-list; the same one-hunk fix went in there because that is the file that failed.

### Raised, and why

Both are in the budget PR, each with the measured bytes in the commit message and in `dist-budget.json`'s `_comment`.

- **`dist/assets` raw 4,390,000 → 4,550,000** (measured 4,507,077, ~1% above). Since 5df954a (#1636, 4,022,385 B) the total grew 484,692 B. New chunks: `pack` +125,201 (the generated pack validator is 107,915 of it), `renderAudio` +61,494 (drum kit, Rust / C++ / DWGS oscillators, filter and distortion stages), three starter packs +59,812, `probe` +16,476, `useQuadCanvas` +14,191, `graph` +14,059, `clipTiming` +13,648, `Offline303Renderer.worker` +14,219 and `stemExport303` +13,608 (stem export through the selected 303 voice), `mediaPeaks.worker` +13,243, `trackStorageUtils` +12,009, `takeWriter.worker` +10,187, `audioClipHost` +8,959. Grown: entry +47,470 (session pack panel, filter / distortion controls and engines, collab bindings), `ArrangementView` +22,761, `CollabBridge` +19,776, `AgentBridge` +15,142, `index.css` +13,263. Shrunk: `rubberband-processor` −55,800, `sustain-processor` −55,755, `OscillatorPanelArt` −16,602, `PianoRollPanel` −12,283. Brotli total 1,065,290 of 2,000,000: the wire cost has room, the raw row bounds parse cost.
- **brotli `agent hook chunk` 40,000 → 43,800** (measured 40,533, ~8% above): `AgentBridge` +15,142 raw since 5df954a, of which the generated co-producer `toolValidators.js` +7,342 and `songEdits.ts` +7,030. Lazy (`?agent=1` / `?e2e=1`), not reachable from the entry chunk, and no module in it is shared with another chunk.

### Checked and not recoverable by import boundaries

- Export-only code is already lazy: `stemExport`, `stemExport303`, `OfflineRenderer` and the render worker are not in the entry chunk.
- Moving a module between chunks does not change the raw total (it sums every file). Only duplication or unreachable code does, and what is left is needed by two realms: the offline 303 engines in the entry chunk and in the worker (~12 KB), the loudness DSP in the entry chunk and `master-loudness-processor` (~12 KB), peaks / MediaStore / mediaFile in `clipTiming` and `mediaPeaks.worker` (~8 KB). Duplication between AudioWorklet chunks (`hyphonNativeImports`, `eventRing`, `eventLayout`, ... ~29 KB) is structural (the gate requires self-contained worklets) and `src/audio-worklets/**` was off limits.
- **Largest levers left, both outside this task:** the two generated validators (`packValidator.js` 107,915 B, co-producer `toolValidators.js` 192,546 B raw, 300 KB together) are a generator-options question (*both compacted since: `scripts/ajvStandalone.ts`*); and `public/dwgs_osc.wasm` (32,039 B) has the same defect `rust_osc.wasm` had: a 20,528-byte `.data` segment with 12 non-zero bytes. Its row passes today, so it was left alone (`dwgs-audio/` was not on the allow-list); fixing it would save about 20 KB and lower its row.

### Verified (fix + budget merged locally, not pushed)

`pnpm run build` exit 0 (gate OK); `pnpm test` exit 0 (469 files, 5,262 tests passed, 20 skipped); `python deploy.py --dry-run` exit 0 (186 files, 32.0 MB, no `--force`); `pnpm run lint` and `pnpm run lint:ratchet` exit 0, `eslint-baseline.json` untouched (`require-await` 62); `pnpm run check:budget-ratchet` exit 0 on each branch. `release-smoke.spec.ts` on Chromium, against the built `dist/`: 8 passed, 1 skipped (TTS, no models). It does not start as written here: the repo's Playwright 1.57 expects chromium build 1200 and this container has 1243, so it ran through a throwaway config (deleted) that only adds `executablePath: /opt/pw-browsers/chromium`. Console, 26 lines: WebGPU "No available adapters" and its fallbacks (Rust OSC takes over), TTS off, the clock line, and the stem export's reported `bass2` fallback; no WASM-instantiate or worklet error, no failed request, cross-origin isolated, `rust` / `cpp` / `dwgs` resolve to `wasm-worklet`.

### Not verified

- Anything with a real GPU adapter or the TTS models; Firefox, WebKit and the rest of the Playwright suite.
- The smaller `rust_osc.wasm` by ear or in a recorded worklet: its output is compared bit for bit with the old binary through the exports, and it instantiates and resolves in the browser, nothing more.
- The offline 303 render worker in a browser: the smoke's stem export fell back for BASS 2 and never reached it.
- `deploy.py` against the real endpoint (dry run only; no token used).
- The `WamFilter.test.ts:176` fix was exercised under synthetic CPU load, not on CI hardware.

## 2026-12-27 release gate and STAGE

`main` (a5f7b69) measured 4,372,749 B in `dist/assets` against the 4,361,000 B row: 11,749 B over before anything was added. No row was raised. Paid for by what the bundle carried without using it:

- Shader template literals ship without comments and indentation (`scripts/shader-strings.mjs`), starter packs write runs of empty steps as a count (`scripts/pack-json.mjs`), and Tailwind no longer emits `--tw-*-opacity` variables that nothing sets: 4,372,749 → 4,310,003 B.
- Both generated validators drop the parts of their embedded schemas that nothing reads, and write plain type errors through a shorter helper (`scripts/ajvStandalone.ts`). Verdicts and errors were compared with the old ones on about 25,000 randomised tool inputs and 3,000 mutated packs: no difference. `agentHookChunkMaxBytes` is lowered with it.
- STAGE and the video export are one new lazy chunk, `StageRoot`, with the new row `stageChunkMaxBytes`.

## 2026-12-28 release gate and parameter locks

`main` (fb937fa) measured 4,360,332 B in `dist/assets`, 668 B under the 4,361,000 B row. Parameter locks add about 44 KB raw (the gesture and lock bar, lock schemas, the export mappings). No row was raised: both generated validators go through a second pass, `compactChecks` in `scripts/ajvStandalone.ts`, that turns the checks and errors ajv repeats hundreds of times into calls of shared helpers. With the locks in, `dist/assets` measures 4,357,862 B. Old and new validators were compared on about 2 million randomly damaged songs, tool inputs and packs, 420 distinct error sites: same verdicts, same errors, same key order.

## 2026-12-28 release gate and recording onto the timeline

`main` (b504728) measured 4,357,862 B in `dist/assets`, 3,138 B under the 4,361,000 B row. Recording (#1812) adds 72,627 B: 4,430,489 B. The row is raised to 4,474,000 B, ~1% above. What grew, chunk by chunk, is in `dist-budget.json`. Looked for and not found: a module in a chunk that does not use it. The take writer worker carries its own copy of the media store and the peak builder, as `mediaPeaks.worker` does, because a worker shares no chunk with the page.

## 2026-12-27 `main` red since #1803 (#1811)

CI and Playwright E2E failed on every push from `879ecc1` to `699354c`. Causes, and whether the test or the product was wrong:

| Failure | Cause | Wrong side | Fix |
|---|---|---|---|
| `nativeArtifactsManifest.test.ts` timeout | `buildNativeManifest` ran `rustc --version` inside `rust-audio/`; with the pinned toolchain missing, rustup downloaded it (12 s here) | test and script | the test passes fixed tool versions; the probe sets `RUSTUP_AUTO_INSTALL=0` |
| 444 `ECONNREFUSED :3000` lines per unit run | the fetch guard let page-relative `.wasm` URLs through to happy-dom's `http://localhost:3000` | test setup | refused before a socket is opened |
| `EnvironmentTeardownError` (`VoiceDesignerSurface`) | `App` starts importing the chassis chunk when it is imported; a short test ended first | tests | the six full-app tests import the chassis and project-runtime chunks at collection |
| `ttsPhraseUpdateDepth.test.tsx` | mounting the whole app is 6–10 s of CPU alone, over the 30 s wait beside the rest of the tier; nothing was stuck | test | one stated mount wait |
| `visual-showcase` × 33 | baselines from 30 Nov showed the dark rack; the white chassis is the default | baselines | the 34 images CI rendered on `699354c` (identical on both attempts), reviewed, are the baselines |
| hint under a chassis screw | found in that review: "Alt+Click sampler step…" sat under the top-left screw on a tablet and off-screen on a desktop | product | centred (`MainSequencer.tsx`) |
| WebKit "playing" console finding | the clock's main-thread fallback on WebKit is by design, like the two already listed | test | added to `INTENTIONAL_WEBKIT` |
| `ai-song-render` centroid 2.57 | the control assumed the notes alone hold the centroid still; since #1772 they do not (424 / 338 / 870 Hz) | test premise | the lane's lift is compared bar by bar against the render without it |

Still red, not changed here:
- `collab-webrtc.spec.ts:215` (two peers ≤ 10 ms apart at the first step): 4 of the last 5 full runs. Passes on an idle machine. With two busy loops beside it the audio clock itself runs slow (step intervals up to 2× nominal) and the peers measure 11–23 ms apart, so the runner's audio, not the room code, sets the result. Needs a decision: a runner with real-time audio, or a transport that corrects steady drift (#1801).
- `collab-undo.spec.ts:45` on WebKit, intermittent, three shapes in three runs: the eight paints split into two steps (presses more than the 500 ms capture window apart); the knob not undone after two Ctrl+Z; the paint not undone after two Ctrl+Z, where the first press took 4.5 s. Not reproduced: no WebKit on the machine this was done on.
- "Lint (strict ratchet, informational)" fails by design (`continue-on-error`) until the gradual rules are on everywhere.

Baselines are refreshed from the `visual-report` artifact the E2E workflow now uploads on every run, after review; a developer's machine has other fonts (5–40 % of pixels differ).

## 2026-12-28 unit tier and strict lint (#1827)

| Symptom | Cause | Wrong side | Fix |
|---|---|---|---|
| `MidiNoteOut.property.test.ts`, seed -731967199: play, mute, unplug leaves a note on | a note-off handed to the browser with a later timestamp was forgotten at once; unplugging drops what is queued | product | remembered until due; one owed note-off per note-on; fixed seeds beside the random run |
| `ttsPhraseUpdateDepth.test.tsx`: project runtime not attached after 120 s | `transportSyncStore` notified every 250 ms with nothing changed. Each update restarts a lazy chunk's render, which never expires, so a render over 250 ms never finished. In Chromium at 6× CPU throttling the chassis did not mount in 60 s | product | notify on change only; `useAppState` reads the sync mode alone |
| strict lint red on every push | 90 violations of four rules | product and tests | fixed; the job now blocks |

The 2026-12-27 entry above says of the mount test that "nothing was stuck". It was.


## 2026-12-30 E2E: the collab timing and undo tests (#1801)

Measured on Chromium, 4 cores, idle and beside 2–3 `yes` loops.

| Test | Finding | Wrong side | Fix |
|---|---|---|---|
| `collab-webrtc.spec.ts` "PLAY starts both on one bar" | every failing repeat of the old test was the output moving (10–100 ms) between the plan and the first step. With both outputs still, 36 of 36 starts were within 10 ms. The ping/pong offset was off by under 1.5 ms usually, 6.4 ms at worst | test premise | 10 ms from the first step when both outputs stayed within 3 ms of the plan; otherwise the two must come within 10 ms for five steps while neither output moves; no such stretch in 30 s skips the test with the reason (`docs/collab.md`, "Playing together") |
| same spec, "two people edit" | the relay-leak regex looked for `Vic`, which random base64 ciphertext can contain | test | the names have a space in them |
| `collab-undo.spec.ts`: paints split into two undo steps | the key presses were further apart than the 500 ms capture window (reproduced at 15× CPU throttling) | test premise | the paints are made while the pointer is held, which holds the group open |
| `collab-undo.spec.ts`: two Ctrl+Z leave the knob or paint in place | **autosave overwrites newer edits** (below) | product | fixed afterwards (next section) |

The new timing test fails when the product is broken: with `hold()` disabled it reports
41 ms apart after the injected 40 ms, and with the start planned 25 ms late it reports
24.7 ms at the first step.

**Product bug, fixed afterwards.** In a `?collab=local` session, autosave (every 8 s) took
a snapshot of the song and `writeSavedSong` wrote it into the live document, reverting
edits made while the snapshot was on its way. See the next section.

**Open, unclassified.** Two of 30 repeats under three busy loops, with the first version of
the new criterion, failed the "held to 10 ms" branch (-19.1 ms and -10.2 ms, outputs moved
under 3 ms). They did not recur in 88 later loaded repeats. Either the output moved between
the two points the test samples, or `watchStart` nudged on a single reading.

The week's merges, Chromium, once each:

| Spec | Result |
|---|---|
| `release-smoke.spec.ts` | 8 passed, 1 skipped |
| `param-locks.spec.ts` (#1824) | 2 passed |
| `timeline-recording.spec.ts` (#1825) | 3 passed |
| `stage.spec.ts`, `stage-export.spec.ts` (#1809, #1826) | 5 and 2 passed (software WebGPU) |
| MIDI out (#1807) | no E2E spec; unit tests only, passing |

Console: no WASM or worklet errors. Outside the STAGE specs the container has no WebGPU
adapter, so the app logs its WebGPU fallbacks. The `localStorage` `SecurityError` in the
collab run comes from the spec's init script on the blank first document. WebKit and
Firefox were not run.

## 2026-12-30 E2E: the last red tests

Read from the reports of CI runs 52483130133 (`27c374e`), 52599335632 (`32fd3db`),
52647205780 and 52726436634 (`a6e02fb`).

| Test | Cause | Kind | Fix |
|---|---|---|---|
| Chromium 1 ms grid | every click of a take off by the same amount (-29.4 to 28 ms): PulseAudio's null sink reports an `outputLatency` that moves in 8 ms steps, the app follows it, and the test's fake cable never passes through the output | test depends on the runner | the cable reports a fixed latency; the 1 ms bound is unchanged |
| Chromium collab start within 10 ms | on the null sink the output moved 19–207 ms against the machine's clock, so since #1860 the bound was skipped | test depends on the runner | the spec runs on Chromium's clock-driven output (`--disable-audio-output`) |
| found on the way: the same spec, after a reload | Chromium dropped the answerer's `HELLO`, sent before the offerer's channel reported open; the next frame read as a wrong secret and blocked the peer (1 reload in 51) | product | the answerer says nothing before the offerer's `HELLO` (80 of 80 reloads) |
| WebKit `arrangement.spec.ts` playhead | an overdue step ran after a later one, so the playhead went backwards; the test also began watching after PLAY | product and test | `scheduleAtAudioTime` runs steps in audio-time order; the observer starts first |
| WebKit `collab-undo.spec.ts` | autosave wrote a stale snapshot into the live document | product | a save takes the store-bound fields from the document |
| Firefox `param-locks.spec.ts` mouse | the knob drag scrolls the page and the step to hold is under the warning banner; `page.mouse` does not scroll | test | scroll the step into view |
| Chromium wasm-load-failure shot (passes on retry) | the GPU-knob fallback toast arrives with the sequencer behind the overlay | load-order race | wait for the grid before the shot |
| `stage.spec.ts` HDR display (red on 3 of the 4 runs) | the STAGE controls hide after 2.5 s without the pointer and the canvas takes the click | test depends on the runner | hover before pressing |
| Firefox `visual-showcase.spec.ts`, 6 shots | TAP/CLICK wraps the header into a fourth row, MIX, MOD, SET, AWAKE, the centred sampler hint, the TEMPO lane and OFF/LOOP/PUNCH | stale baseline | regenerated from CI renders (7 files) |

`collab-webrtc.spec.ts` "two people edit" was already fixed by #1860.

Collab starts on the clock-driven output, 4 cores: 6 runs in a row, 18 measurements, at most
2.8 ms apart, outputs moved at most 0.4 ms, none skipped.

**Left as it is.** In Firefox at 1280×720 the four-row header leaves the arrangement panel
showing its TEMPO lane only; the track lanes need scrolling.

**Not verified.** On a real Linux desktop whose reported `outputLatency` wanders, takes move
with it. Whether that is right depends on the report being true.
