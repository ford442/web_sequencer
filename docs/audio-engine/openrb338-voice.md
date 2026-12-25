# openrb-338 TB-303 voice (Vintage / 2.0)

Status: **shipped: bundled in the default build, plays bit-exact live; the
offline 303 render uses the same module** (#1725). The two voices are in the
303 voice selector, persist in songs and can be set by RBS import.
[`openrb338/`](../../openrb338/README.md) is a standalone GPL-3.0-only crate
that builds a 45 KB `openrb338.wasm` with no imports, matching openrb-338 bit
for bit at 44.1 kHz ([Verification](#verification)). Hyphon is
GPL-3.0-or-later, so the default build bundles it
([openrb338-licensing.md](openrb338-licensing.md), signed off 2026-12-04). The
main thread loads it on the first openrb voice and the 303 worklet plays it,
live output equal to the reference render bit for bit at a 44.1 kHz context.
A stub build (`HYPHON_OPENRB338=0`) leaves it out, and the voices there play
**Stock Open303**, as they do when the module fails to load at runtime.

The stem / WAV export renders SYNTH A / B (on `303-saw` / `303-sqr`) and
BASS 2 through the voice `model303` selects, openrb-338 included
([Stem export](#stem--wav-export) below). The XM export builds each 303
part's instrument from one note of that voice ([XM export](#xm-export) below).

Open gaps: a stem part falls back to the generic per-hit synth, and says so in
the export report, when the engine cannot play what the part uses (a note FX
chain on any voice, microtiming, ratchets; see below; rests and note lengths
render on every voice since #1773); the stem is bit-exact with live only for openrb-338 at 44.1 kHz; and the owner
listening check below is still to do.

openrb-338 is a bit-exact reimplementation
of the ReBirth 2.01 TB-303, written in Rust, covering both of ReBirth's sound
modes. Hyphon's other ReBirth voices (`rebirth-338-1.5`, `rebirth-2.0`) are
open303 coefficient profiles: "inspired by", not bit-exact.

## Voices

| Id | Label | Family | Mode | Licence |
|----|-------|--------|------|---------|
| `openrb338-vintage` | openrb-338 Vintage | `openrb338` | ReBirth "Vintage" (the 1.x 303) | GPL-3.0-only |
| `openrb338-2.0` | openrb-338 2.0 | `openrb338` | ReBirth "2.0" | GPL-3.0-only |

The ids are stable and are saved in `SynthParams.model303`. `engine303` is
mirrored as `open303`, so older builds load these songs with the stock
voice.

In `Voice303Selector`, the family uses a rose theme and an **OPENRB** badge.
Each button carries a **GPL** pill, which reads **GPL · stub** while the
module is missing. While one of these voices is active and the module is
missing, the selector also shows a status line: in a stub build
*"openrb-338 module not bundled · plays Stock Open303 · song keeps this voice"*;
in a build that has the module but failed to load it at runtime (fetch,
compile, ABI), *"openrb-338 module failed to load · … (reason)"*. The runtime
reason comes from the worklet's `openrb338-unavailable` message
(`src/engines/openrb338Status.ts`) and clears when a part plays the module.

## Controls

The voices take the same path as every other 303 voice. Nothing about them
is per-voice on the TypeScript side:

| Control | Path |
|---------|------|
| cutoff, resonance, env mod, decay, accent, tuning | `OPEN303_PARAM_IDS` (`src/audio-worklets/open303/shared.ts`), with the same normalized 0–1 ranges as open303 / jc303. The module maps each one to a ReBirth knob position, `round(v * 127)`. A knob byte `b` sent as `b / 127` comes back as exactly `b`. |
| waveform | `>= 0.5` selects square. |
| volume | Linear gain after the core. `1.0` equals ReBirth's default mixer (channel 100, master 100: ×0.2009, peaks near 0.5). The raw 303 bus peaks near 2.6. |
| raw knobs (optional) | Param id `64 + ctrl` (ctrl 2 tune … 8 waveform) takes the knob byte 0–127 directly, for RBS import. Id `72` sets the linear output gain (`1.0` = raw bus). |
| note | MIDI 36 (C2, 65.4 Hz) is ReBirth's pitch origin, so pitches match the other 303 voices. Notes outside the pitch table (−48…+47 semitones around C2, tune included) are folded by octaves. |
| slide | Live: a `noteOn` record with `a0 = OPENRB338_SLIDE_ARG` (1), which `playSynth` sets for a step slid into. The worklet drops the previous note's pending `noteOff` on that frame, so the note-on lands while it is held and the module glides (no envelope retrigger, ReBirth's fixed glide). A `noteOn` without the flag over a held note retriggers, and a note held 8 s is released, as the native `MonoNoteEngine` does for the other 303 voices. The ABI itself reads any `noteOn` while a note is held as a slide; a `noteOff` for any other note while one is held is dropped as stale. |
| accent (per step) | Velocity > 100, the same as `ACCENT_VELOCITY_THRESHOLD` in `open303_wrapper.cpp`. |
| rest step (optional) | `openrb303_rest(note, velocity)`, then `noteOff(note)` half a step later. This is how ReBirth plays a rest step; see [Divergences](#divergences-from-rebirth). Live: a `noteOn` / `noteOff` pair with `a0 = OPENRB338_REST_ARG` (2), sent only to an openrb voice; the worklet passes the `noteOff` on only while no note is held, and drops both if the module lacks the export. A sliding rest (divergence 3) is `openrb303_rest_slide` instead, live a pair tagged `a0 = OPENRB338_SLIDING_REST_ARG` (3); a module without that export plays it as a plain rest. |
| slide time knob (`portamento` / `slideTime`) | **Ignored.** ReBirth's slide time is fixed, and a bit-exact model has no knob for it. |
| filter mode (`OPEN303_FILTER_MODE`) | Ignored. ReBirth has no equivalent. |

## Port path (chosen): separate optional Rust → WASM module

| Option | Verdict |
|--------|---------|
| Link a C++ port into `hyphon_native.wasm` | **No.** That would make the shared native binary, which every voice, drum and FX path uses, a GPL-3.0-only work. A hand port also risks losing bit-exactness. |
| **Isolate `Tb303` + tables into a small Rust crate → `wasm32-unknown-unknown` → `openrb338.wasm`** | **Chosen.** No translation, so bit-exactness carries over. It stays its own module and its own build, and the default build can leave it out. |
| Clean-room reimplementation | Fallback only, if the licence decision rules out shipping openrb code at all. Bit-exactness would have to be re-proved against reference renders. |

How it plugs in:

1. **Crate** (#1537): `Tb303` plus the tables it needs, without `Block` or
   the rest of the engine. A thin `#[no_mangle] extern "C"` wrapper
   implements the ABI in
   [`src/audio-worklets/openrb338.ts`](../../src/audio-worklets/openrb338.ts)
   (`Openrb338Exports`: `openrb303_create(sampleRate, mode)`, `set_mode`,
   `set_param`, `note_on`, `note_off`, `all_notes_off`, `buffer`, `render`,
   and `abi_version` = `OPENRB338_ABI_VERSION`).
2. **Build**: its own script, `build:wasm:openrb338`, run by `build:release`,
   `build:release:changed` and `dev` (not part of `build:native`). Its
   source stays in its own directory with its own `LICENSE` (GPL-3.0). This is
   a separate world under the "Four Worlds" rule (AGENTS.md), as `rust-audio/`
   (the `rust-*` voices, #1664) is.
3. **Bundling** (#1727): the Vite plugin in scripts/openrb338-flavour.mjs
   emits `openrb338/pkg/openrb338.wasm` as a hashed asset, defines
   `__HYPHON_OPENRB338__` for the main thread and every worklet bundle, and
   writes the GPL-3.0 text and the notice into `dist/`. On by default;
   `HYPHON_OPENRB338=0` makes a stub build. `vite build` fails, with the
   command to run, when the module was never built; the dev server warns and
   runs the stub, and Vitest never needs it.
4. **Load** (#1728): `Openrb338ModuleLink` (`src/engines/`) fetches and compiles
   the module once per page through `src/audio/openrb/openrbModule.ts` (shared
   with the low-pass), only when a part first selects an openrb voice, and
   posts `init-openrb338 { bytes, url }` — or `{ bytes: null, reason }` — to the
   node before the `set-303-model` that selects it. It sends bytes, never the
   compiled `WebAssembly.Module`: browsers have shipped versions that drop a
   posted Module at the worklet port, with only a `messageerror` to show for it.
5. **Route** (#1729): `Open303EngineSelection.attachOpenrb338()` compiles and
   instantiates it (one instance per worklet scope, shared by every 303 part) and checks
   `supportsOpenrb338()`. `setOpenrb338Model()` gives the part its own voice
   (`openrb303_create`; Vintage ↔ 2.0 is `openrb303_set_mode` on it) and sets
   the `openrb338` engine; switching away quiets and destroys the handle.
   `open303/openrb338LiveVoice.ts` queues the part's note / param records in
   frame order and renders the quantum in pieces, applying each on its frame.
6. **Flip** (#1730): `isOpenrb338ModuleBundled()` reads the define. Songs saved
   before already carry the id.

### Without the module

```
Voice303Selector ─▶ SynthParams.model303 = 'openrb338-2.0'   (persisted as-is)
                 ─▶ Open303Oscillator.setModel303 ─▶ set-303-model {engine:'openrb338'}
main:    Openrb338ModuleLink ─▶ init-openrb338 {bytes: null, reason}   (no request in the default build)
worklet: no module ─▶ post 'openrb338-unavailable' {reason} ─▶ setModel('stock-open303')
main:    reportTB303ModelFallback(…, 'openrb338') + openrb338Status (selector shows the stub)
```

A fetch, compile, ABI or `openrb303_create` failure takes the same path with
its own reason.

### Offline

The model-aware offline 303 render (`render303Offline*`, `render303FreezeOffline`
in `src/audio/OfflineRenderer.ts`) renders an openrb voice through the same
module (`src/audio/offline/OfflineOpenrb338Engine.ts`, main thread, the
reference driver `compare303/openrb338Voice.ts`), at 44.1 kHz by default, so
it is bit-exact. Without the module it renders Stock Open303 and reports it,
which is what the live part plays then too. `freezeThroughPatch` renders a
303 part (`part303`) through the same route as the stem export, below, and
reports it in `voices303`; a part the route cannot play keeps the generic synth
(`utils/patternRenderer.ts`) and says why.

### Stem / WAV export

`renderStemFiles` (`src/utils/stemExport.ts`) hands each 303 part to
`src/utils/stemExport303.ts`: SYNTH A / B whose waveform is `303-saw` /
`303-sqr`, and BASS 2, which is always a 303. It resolves the voice with
`resolveTB303FreezeJob` (`normalizeTB303Model` for the id and legacy
`engine303`, then the freeze tail: `live-highfid` / `highfid-cpu` render on
highfid-cpu), maps the notes the way `playSynth` does (TUNE in semitones, knob
scaling, accent above velocity 100, a slide needs a note before it, and BASS 2
always at `playSynth`'s default velocity, so always accented) and renders with
`render303FreezeOffline` at the export's sample rate. SYNTH A / B keep the
live accent / env-mod defaults; BASS 2 sends its own. The part's `volume` now
applies (the generic path ignored it), velocity is the accent flag rather than
a gain, and the song's automation lanes reach the voice as `paramSteps`.

The pattern gained three fields for this (`Offline303Step.rest`, `.gate`,
`Offline303PatternData.exactStepTiming`), and a fourth for ReBirth's rest step
(`Offline303Step.rebirthRest`, [divergence 2](#divergences-from-rebirth)), which
only openrb-338 plays. openrb-338 plays rests and note lengths through its
frame-addressed event script and real amplitude gate. Every other engine plays
them as its live voice does: a rest sends nothing and the note rings on through
its VCA decay, a note length is inaudible, and a slide retriggers, because the
live voices release the held note before the next one (#1773,
[303-render-vs-live.md](303-render-vs-live.md)). Exact step timing places step *i* at `round(i · step · rate)`
instead of `i · round(step · rate)`, which drifted 5.8 ms over 512 steps at
120 BPM / 44.1 kHz; the freeze path's grid is unchanged.

A part keeps the generic render, and `StemExportReport.voices303` (and
`metadata.json`, the console and the engine telemetry, and a toast in the
dialog) says why, when it uses what its engine cannot play: any active note FX
chain, a filter type / filter source / distortion source other than the
defaults (the 303 voice has none of those stages), microtiming or ratchets,
and, on openrb-338, a note still held when the next plain note starts. A render that throws or returns
non-finite samples falls back the same way; the rest of the export continues,
and an abort still aborts. `jc303` offline is Stock Open303's coefficients
(`resolveOffline303Model`), and a missing openrb-338 module is Stock Open303,
as live: both are rendered and reported as degraded. openrb-338 is bit-exact
at 44.1 kHz only; at other rates the module's output is resampled and the row
says so.

### XM export

XM is a sample tracker: an instrument is one sample, repitched per note, and a
pattern row holds a note and a volume. `buildSongXM` (`src/utils/xmExport.ts`)
asks `src/utils/xm303OneShot.ts` for each 303 part's instrument (the same parts
as the stems: SYNTH A / B on `303-*`, and BASS 2). It is one note of the
selected voice, through `render303FreezeOffline` with the stem's knob mapping
and engine resolution: C4 with TUNE applied, at `playSynth`'s default velocity
(102, so accented, which is what a step with no velocity plays live), held for
one song step at the song tempo, at the export's sample rate.

- **openrb-338** then rests while the tail rings out (at least 2 s), and
  trailing silence is cut. That sample is bit-for-bit the first note of the
  stem a part with only that C4 renders (`xm303OneShot.test.ts`), and so of
  what the live voice plays for it.
- **Every other voice** has no gate offline, so its render stops with the step
  and the last 5 ms fade out where the live release would be.

The format leaves out what lives in the 303's state from note to note:
per-note accent (an XM volume only scales the sample), slides, note length,
rests and knob automation. Each instrument's row in `XmModuleResult.voices303`
(same shape as the stem export's `Stem303PartReport`) says so, along with the
engine that sounded. A part with a filter or distortion stage the 303 has none
of, or a render that fails or is silent, keeps the generic one-shot
(`bass2ToSynthParams` for BASS 2), and its row and the console say why.

### Memory and the audio thread

`openrb338.wasm` is a Rust module whose memory can grow, unlike the
`hyphon_native` modules (`ALLOW_MEMORY_GROWTH=0`). It only allocates in
`openrb303_create` (the voice, its resampler, the 152 KiB tables on first use)
and `openrb303_buffer`; the worklet calls both from the message handler when
a part selects the voice, never from `process()`. `openrb303_render` and the
note / param calls do not allocate, so the render path never calls
`memory.grow`. The live voice still re-takes its `Float32Array` view whenever
`memory.buffer` changes (another part's create may grow it). A Rust panic is
a wasm trap; it throws out of the render call into `process()`'s catch, which
silences the block and logs (bounded) rather than throwing.

This is checked, not just argued:

- **The audio-thread calls cannot grow memory.** `openrb338/examples/render_path.rs`
  (run by `pnpm run verify:openrb338`) walks the shipped module's static call
  graph from every export `process()` uses (`render`, `note_on`, `note_off`,
  `set_param`, `set_mode`, `all_notes_off`, `rest`, `is_bit_exact`) and finds
  no `memory.grow` outside Rust's panic machinery. It reads names from the same
  build left unstripped, after checking the two code sections are
  byte-identical. Inside the panic handler, the panic hook is called
  indirectly and formats a message, which can allocate, but with
  `panic = "abort"` that path ends in a trap whatever it does. The render
  buffer is allocated once by `openrb303_buffer` and reused
  (`std::mem::take` / put back, no allocation). Measured, too: 16 voices
  rendering 20 000 blocks each with random notes and knobs leave the memory
  size unchanged.
- **What can trap on the audio thread.** Only Rust panics. The walk lists the
  panic entries each export can reach: `render` can reach bounds checks (the
  pitch, filter-row and filter-column table lookups), a divide-by-zero check
  and `panic_fmt` (the slot table's `RefCell` borrow); the event calls reach
  `panic_fmt` and, for `note_on` / `rest`, bounds checks. The indices are
  bounded by construction (cutoff clamped by `clamp_c`, knobs at most 127,
  notes folded into the pitch table, divisors constant) and the borrow is never
  re-entered, so none of them fire in the verification scenarios or the fuzz
  above. They cannot be ruled out statically, so the worklet contains them
  (the `process()` catch above).
- **Setup does grow memory.** `openrb303_create` (the first one builds the
  152 KiB tables) and `openrb303_buffer` allocate, from the message handler,
  never from `process()`. Measured: 1088 KiB at instantiation, 1344 KiB after
  the first voice, 1408 KiB with all 16.

## The module (`openrb338/`, #1537)

`openrb338/` is its own world: a Rust crate that is not a member of any
workspace, with its own `LICENSE` (GPL-3.0), pinned toolchain and opt-in build.
See [`openrb338/README.md`](../../openrb338/README.md) for the provenance and
the list of changes made to upstream's files.

| Layer | File | What it does |
|-------|------|-------------|
| Core | `src/tb303.rs`, `src/tables.rs` | Upstream's `Tb303` and the tables it reads, extracted from `orb-engine` at `88a1770`. The DSP code is unchanged; only the sequencer trait impls are replaced by inherent methods. It renders 64-sample blocks at 44.1 kHz. |
| Adapter | `src/voice.rs` | Turns host events into ReBirth step bytes, normalized params into knob positions, blocks into any frame count, 44.1 kHz into the host rate, and applies the output gain. |
| ABI | `src/ffi.rs` | `#[no_mangle] extern "C"`, handles are 1-based slot numbers (0 = none, bad handles are no-ops), up to 16 voices per instance. |

The module also exports an optional `openrb_lp_*` group: ReBirth's PCF
low-pass (`src/pcf_lp.rs`, `src/lowpass.rs`), which the patch bay's low-pass
nodes use in openrb mode. See [openrb-lowpass.md](openrb-lowpass.md).

```bash
pnpm run build:wasm:openrb338   # -> openrb338/pkg/openrb338.wasm (gitignored)
```

```bash
pnpm run verify:openrb338       # + cargo tests, reference renders, wasm bit check
```

### ABI (revision 1)

All exports are numbers in and out. Pointers come back as `i32`, so use
`>>> 0` on them.

| Export | Signature | Notes |
|--------|-----------|-------|
| `openrb303_abi_version` | `() → u32` | `1` = `OPENRB338_ABI_VERSION` |
| `openrb303_create` | `(sampleRate: f32, mode: u32) → handle` | `mode` from `OPENRB338_MODE_IDS`. Returns 0 for a rate outside 8–384 kHz, an unknown mode, or a full slot table. Allocates. |
| `openrb303_destroy` | `(handle)` | |
| `openrb303_set_mode` | `(handle, mode: u32)` | The engine switches at the next block and the amp constants at the next note event, as with ReBirth's msg 36. |
| `openrb303_set_param` | `(handle, paramId: u32, value: f32)` | See [Controls](#controls). |
| `openrb303_note_on` | `(handle, note: i32, velocity: f32)` | Velocity 0 is a note-off. |
| `openrb303_note_off` | `(handle, note: i32)` | |
| `openrb303_all_notes_off` | `(handle)` | ReBirth's stop (slot 6): clears the slide flag, then note-off. Not a reset, so the tail decays. |
| `openrb303_buffer` | `(handle, maxFrames: u32) → ptr` | Mono f32 render buffer. Call it at setup; it moves only if a later call asks for more frames. Allocates. |
| `openrb303_render` | `(handle, frames: u32)` | Renders into the buffer. Does not allocate. |
| `openrb303_rest` *(optional)* | `(handle, note: i32, velocity: f32)` | A ReBirth rest step. |
| `openrb303_rest_slide` *(optional)* | `(handle, note: i32, velocity: f32)` | A ReBirth rest step with its slide flag set: its half-step note-off is skipped and the next note is legato (divergence 3). |
| `openrb303_is_bit_exact` *(optional)* | `(handle) → u32` | 1 when the host runs at 44.1 kHz. |

`supportsOpenrb338()` accepts the built module as it is. The ABI is immediate
(no event ring). The core takes control changes at 64-sample block
boundaries, as ReBirth does. A worklet that splits its 128-frame quantum at
event offsets therefore gets ReBirth's timing; it does not get sample
accuracy.

### Verification

`pnpm run verify:openrb338` runs this whole chain.

- **Tables.** The pitch, filter (8 × 1024 × 4), smoother and level-curve
  tables are bit-identical to upstream's. Upstream itself checks them against
  dumps of the running ReBirth.dll.
- **Native adapter vs upstream.** Upstream `orb-engine` is a git
  dev-dependency at the same revision. It plays 7 scenarios (16.6 s in total)
  through its sequencer calls: both sound models, saw and square, accents,
  slides, rests, random moves of every knob, mid-song mode switches, and a
  stop with a note sounding. The adapter plays the same scenarios through host
  events, and the output matches **bit for bit**. Render chunk sizes of 64,
  128, 4096 and an irregular `37/91/200/1/128` all match. The two event
  encodings are built independently, so the test also checks the note, slide,
  accent and param mapping.
- **WASM vs upstream.** `tools/verify-wasm.mjs` drives `openrb338.wasm` from
  Node through the C ABI only. It matches upstream's native renders **bit for
  bit** in every scenario and chunking. The floating-point behaviour carries
  over: the core uses only IEEE f64/f32 arithmetic in upstream's operand
  order, with no FMA and no fast-math. Float-to-int casts truncate, and the
  transcendentals come from the pure-Rust `libm` that upstream pins
  (`=0.2.16`), so wasm32 and x86-64 give the same tables.
- **48 / 96 kHz.** The output is finite and within 0.01 dB of the reference's
  RMS level. It is not bit-exact; see below.
- **Cost.** About 1–2 µs per 128-frame quantum for one voice in Node, which is
  about 0.05 % of real time. The tables (152 KiB) are built once per module
  instance, in a few ms.

### Divergences from ReBirth

1. **Host rate.** Every ReBirth constant assumes 44.1 kHz. Off that rate, the
   core still runs at 44.1 kHz and is resampled with a 4-point Catmull-Rom
   interpolator (2 samples of latency, no anti-alias filter, so it is meant
   for up-conversion). The tone is the same, but the output is not
   bit-exact. Bit-exact playback needs an AudioContext at 44.1 kHz. The
   offline render paths (freeze, export) can always render at 44.1 kHz.
2. **Rest steps.** ReBirth runs note-on for a rest step too. That moves the
   pitch, decay and accent state that a released note's tail and the next
   note hear, and the half-step note-off loads the release constants. A host
   that sends nothing for rests is bit-exact only up to the first rest step;
   after that, in the scenarios above, a sounding step's energy is off by
   0.9–5.8 dB at worst, and most steps stay within 1 dB
   (`host_without_rests_differs_only_in_rest_step_tails`).

   **RBS imports now send them live.** The DEVL parser keeps a rest step's
   pitch byte (`Tb303Step.restPitch`, with its transpose and accent); the
   importer puts it on the part as `PartSequence.rests`, parallel to `steps`
   (a note name, the velocity a note with that accent gets, and the steps to
   the note-off: 0.5, or 1 when expanded to 32 steps). Where the step handler
   skips an empty step, a rest there goes through `playRest303` →
   `Open303Manager.rest*` → `Open303Oscillator.rest`, which sends it only
   while the part's voice is openrb-338: a `noteOn` / `noteOff` pair tagged
   `a0 = OPENRB338_REST_ARG` (2), timed from the same step time and step
   length as the notes. The worklet keeps those records from every native
   voice; `Openrb338LiveVoice` calls `openrb303_rest` on the rest's frame and
   passes its `noteOff` on only while no note is held, and a slide does not
   drop it. An imported DEVL pattern with rests, played through the
   processor at 44.1 kHz, equals the module driven directly with the same
   calls, bit for bit (`open303Processor.openrb338.test.ts`). Export writes
   the kept byte back, and a session pack carries the rests (format v3).

   **The offline renders send them too.** A stem / WAV export of an
   openrb-338 part turns each rest into an `Offline303Step` with `rest` and
   `rebirthRest` set (`stemExport303.ts`); `openrb338PatternScript` sends the
   module's rest on its step and the rest's note-off `gate` steps later, and
   the reference driver passes that note-off on only while no note is held,
   as `Openrb338LiveVoice` does. Same-frame order follows the live queue: a
   note's gate close before a rest on its frame, a rest after a note-on on
   its frame, a rest's note-off before a note-on on its frame. Song mode and
   arrangement clips carry `PartSequence.rests` through `resolveSongTimeline`
   (`writeClip`, `tilePartSequence`). The stem of an imported DEVL pattern
   with rests, and of a hand-built part with rests under held notes and on
   gate closes, equals the live 303 worklet bit for bit at 44.1 kHz
   (`stemExport303.openrbRest.test.ts`). The comparison harness sends them to
   its openrb-338 backends ([303-voice-comparison.md](303-voice-comparison.md)).
   The freeze (`freezeThroughPatch` with `part303`) renders through the same route, so a
   frozen openrb-338 part plays its rests too.

   **Rests can be drawn by hand.** Alt + click (or Alt + Enter) on an empty
   SYNTH A, SYNTH B or BASS 2 step puts a rest there, and again takes it off
   (`toggleDrawnRest` in `utils/restSteps.ts`). It gets the pitch of the
   nearest note before it in the pattern (wrapping; the track's default note
   on an empty part), no accent (velocity 0.8, as an imported plain rest) and
   ReBirth's half-step note-off. Alt + click on a note still toggles its slide.
   The grid draws a rest as a dashed outline marked R on its empty step, and
   names it ("Rest D#2") to a screen reader. A drawn rest is the same
   `PartSequence.rests` entry an import makes, so it plays live, in the stem
   export and in a session pack, and an RBS export writes it as a rest step.
   Like an imported one, it is heard only through the openrb-338 voice, on a
   SYNTH A / B part only while its waveform is `303-saw` / `303-sqr`.

   Still not sent: rests of legacy-format songs (the file has no pitch for
   them). Editing a step drops its rest, and a rest's own pitch cannot be
   changed yet (draw it again after another note).
   Still not sent: rests of legacy-format songs (the file has no pitch for
   them) and rests drawn by hand. Editing a step drops its rest.
   A whole song is still not ReBirth's render: Hyphon gates imported notes for
   a full step, where ReBirth closes them half a step in.
3. **Sliding rest step: supported.** A rest step with its slide flag set
   keeps the core's slide flag on, so ReBirth skips the rest's half-step
   note-off and plays the next note legato (no envelope retrigger; the pitch
   glides from the rest's). The host has no note to hold over it, so the
   module has its own optional export, `openrb303_rest_slide`
   (`Voice::rest_slide`). In the crate's scenarios, a sliding rest sent as a
   plain rest no longer matches upstream (`a_sliding_rest_needs_rest_slide`);
   with the export the module and the wasm match it bit for bit
   (`vintage_sliding_rests`, `v2_sliding_rests`).

   The importer keeps the DEVL slide flag on a rest
   (`PartSequence.rests[i].slide`), RBS export writes it back, and a session
   pack carries it (**format v4**). Live, `Open303Oscillator.rest` tags the
   pair `a0 = OPENRB338_SLIDING_REST_ARG` (3); `Openrb338LiveVoice` calls
   `openrb303_rest_slide` and queues the note-off as a rest's (the module
   skips it). The stem export (`Offline303Step.slide` on a `rebirthRest`
   step) and the comparison harness (`slide` on the `rest` event) send it
   the same way, and a stem with sliding rests equals the live worklet bit
   for bit at 44.1 kHz (`stemExport303.openrbRest.test.ts`). A rest drawn by
   hand never slides: there is no control for it yet.
4. **Hyphon's slide scheduling.** `playSynth` gives a note that is *slid
   into* (`slideFromFreq` set) no `noteOff`, and gives the note before it a
   `noteOff` at its own end. The openrb ABI needs ReBirth's form instead: the
   note before a slide is still held when the slide's `noteOn` arrives, and
   every note gets its `noteOff`. Without that, two things go wrong. A gate
   shorter than the step turns the slide into a retrigger. And the slid-into
   note is still held when the following step's `noteOn` arrives, so that
   step slides too. The other 303 voices do not hit either problem, because
   the native `MonoNoteEngine` always retriggers. The openrb route fixes both
   in the worklet: `playSynth` marks the slid-into note-on with
   `OPENRB338_SLIDE_ARG`, the voice drops the previous note's pending
   `noteOff` on that frame and glides, and a later note-on without the flag
   retriggers (closing the slid-into note). Tested bit for bit against the
   ReBirth-form reference.
5. **Slide time, filter mode.** ReBirth has neither, so both are ignored.

### Integration

Done as planned (#1725): see [How it plugs in](#port-path-chosen-separate-optional-rust--wasm-module)
steps 3–6. Two details differ from the original plan: the voice is not a
voice-core prefix (the module has no event ring, so `openrb338LiveVoice.ts`
keeps one), and slides travel as a flag on the note-on (`OPENRB338_SLIDE_ARG`)
rather than as a change to how `playSynth` gates notes, so the native 303
voices are untouched.

## RBS import

The `RbsImportOptions.tb303Voice` option sets the voice on the TB-303 data,
wherever `tb303ATarget` / `tb303BTarget` routes it (SYNTH A, SYNTH B or
BASS 2, including song-mode per-slot params). It is also in the import
modal as **TB-303 voice**.

| Value | Voice written |
|-------|---------------|
| `stock` (default) | `stock-open303` |
| `openrb338-vintage` | `openrb338-vintage` |
| `openrb338-2.0` | `openrb338-2.0` |
| `openrb338-auto` | 1.x files (`isV15SubsetVersion`) → Vintage, otherwise 2.0 |

The default stays `stock` until the module ships, so a fresh import never
selects a voice that silently falls back.

### Per-303 mode (two openrb-338 303s)

ReBirth has two independent 303s. `RbsImportOptions.tb303VoiceA` and
`tb303VoiceB` override `tb303Voice` for one TB-303 each (undefined = inherit),
so a song can load with, for example, 303 A in Vintage and 303 B in 2.0. The
import modal shows them as **TB-303 A voice** / **TB-303 B voice** ("Same as
above" = inherit). Each override follows its 303's data to wherever
`tb303ATarget` / `tb303BTarget` sends it, including BASS 2 and the song-mode
per-slot params (`resolveRbsTb303VoiceFieldsFor` in
`src/importers/rbs/importer/synthParams.ts`).

`openrb338-auto` resolves per 303: Vintage when the file is 1.x
(`isV15SubsetVersion`) **or** the song's GLOB vintage byte (`0x1ea`) is
exactly 1, otherwise 2.0. ReBirth stores that flag once per song, not per 303,
so to give the two 303s different modes from one file, set the per-303
override explicitly.

After import, `Voice303Selector` shows a **Mode: Vintage / 2.0** toggle
whenever an openrb-338 voice is active. It switches between the two voice ids
on that track only, so SYNTH A, SYNTH B and BASS 2 each keep their own mode.

**Running both at once.** Each 303 track has its own worklet and its own
openrb-338 handle (`openrb303_create` per track; up to 16 voices per module
instance), and the mode is per handle (`openrb303_set_mode`). Two 303s in
different modes share no state. The tables are read-only and built once per
module instance.

### Timing and control-rate differences from ReBirth

- **Control rate.** The core takes note, mode and knob changes at 64-sample
  block boundaries at 44.1 kHz (≈1.45 ms), as ReBirth does. Hyphon sequences
  at sample-accurate offsets inside a 128-frame quantum, so an event can land
  up to one 64-sample block late compared with other Hyphon voices — the same
  quantization ReBirth applies, not the sample accuracy of Stock Open303.
- **Mode switch.** A mode change takes effect at the next block for the
  engine and at the next note event for the amp constants (ReBirth msg 36), so
  toggling Vintage / 2.0 on a held note is not instantaneous.
- **Sample rate.** Bit-exact only at 44.1 kHz; at 48 / 96 kHz the output is
  resampled (see Verification), adding a little latency and dropping bit
  exactness.
- **Sequencer timing.** Step timing, shuffle and tempo come from Hyphon's
  sequencer, not ReBirth's tick clock, so groove matches ReBirth's to the
  sequencer's resolution, not to the tick.
- **Automation.** Imported knob automation is applied at Hyphon's automation
  rate and then quantized to the 64-sample block, so fast tweaks are smoothed
  slightly differently from ReBirth's per-tick knob messages.
- **Slide time / filter mode** are ignored (ReBirth has neither).

## Licence decision (GPL-3.0-only)

The full decision record is [openrb338-licensing.md](openrb338-licensing.md): facts, what is
and is not allowed, the options, and the recommended strategy. In short:

- openrb-338 is **GPL-3.0-only**, and the adapter and ABI code in `openrb338/` are derived
  from it. A build that contains `openrb338.wasm` can only be conveyed under GPL-3.0 terms,
  with source. The separate `.wasm` file does not exempt the JS/TS that drives it.
- Hyphon already ships Rubber Band (GPL-2.0-or-later), so a GPL-3.0 app licence is the
  consistent choice. The owner chose GPL-3.0-or-later on 2026-12-04.
- The module stays out of `hyphon_native.wasm` and out of `build:native`. The default build
  bundles it; a `HYPHON_OPENRB338=0` stub build does not, and its voices play Stock Open303.
  `check-release-dist.mjs` fails a default dist that lacks exactly one copy of the module,
  its licence or its notice, and a stub dist that contains any of them.
- The default build ships the notice (`openrb338/THIRD_PARTY_NOTICE.md`, appended to
  `THIRD_PARTY_NOTICES.md`), the licence text (`licenses/openrb338-GPL-3.0.txt`) and the
  corresponding-source pointer.

## Code map

| File | Role |
|------|------|
| `src/audio-worklets/openrb338.ts` | Ids, modes, ABI contract, `supportsOpenrb338`, `OPENRB338_SLIDE_ARG`, `isOpenrb338ModuleBundled` (the build define) |
| `openrb338/src/{tb303,tables}.rs` | The extracted openrb-338 core (GPL-3.0-only) |
| `openrb338/src/{voice,ffi,resample}.rs` | Host adapter, C ABI, rate converter |
| `openrb338/examples/render_path.rs` | The memory check: no audio-thread export reaches `memory.grow` |
| `openrb338/tests/reference.rs`, `openrb338/tools/verify-wasm.mjs` | Bit-exact checks against upstream (native and wasm) |
| `scripts/openrb338-flavour.mjs` | `HYPHON_OPENRB338` flavour: Vite plugin, define, virtual URL module, notices |
| `src/audio/openrb/openrbModule.ts` | Fetch + compile once per page (voices and low-pass) |
| `src/engines/Openrb338ModuleLink.ts` | Lazy `init-openrb338` hand-off to each 303 node |
| `src/engines/open303StatusListener.ts`, `src/engines/openrb338Status.ts` | `openrb338-unavailable` → fallback report and runtime status |
| `src/engines/TB303Models.ts` | Catalog entries (`family: 'openrb338'`, `license`, `optionalModule`), `isTB303ModelModuleBundled` |
| `src/audio-worklets/open303/engineSelection.ts` | `attachOpenrb338`, `setOpenrb338Model`: instantiate, route, fall back |
| `src/audio-worklets/open303/openrb338LiveVoice.ts` | The live voice: event queue, mono rules, slides, sub-block render |
| `src/audio-worklets/open303-processor.ts` | Routes notes / params / stops / render to the openrb voice when it is the engine |
| `src/audio/offline/OfflineOpenrb338Engine.ts` | Offline step-pattern render through the module |
| `src/components/Voice303Selector.tsx` | Rose theme, GPL pill, stub status line (build or runtime reason) |
| `src/importers/rbs/importer/synthParams.ts` | `resolveRbsTb303VoiceFields`, the `tb303Voice` option |

Tests: `cargo test` in `openrb338/` (plus `pnpm run verify:openrb338`),
`src/audio-worklets/__tests__/open303Processor.openrb338.test.ts` (stub module:
ABI mismatch, instantiate failure, mode switch, destroy, slide / accent, stuck
note; real module: live output equals the reference render bit for bit at
44.1 kHz in both modes and both slide forms),
`src/engines/__tests__/Openrb338ModuleLink.test.ts`,
`src/audio/offline/__tests__/OfflineOpenrb338Engine.test.ts`,
`src/__tests__/openrb338Flavour.test.ts`, `src/__tests__/checkReleaseDist.test.ts`,
`src/__tests__/TB303Models.test.ts`,
`src/components/__tests__/Voice303Selector.test.tsx`,
`src/__tests__/RbsImporter.test.ts` (`tb303Voice`), and
`tests/openrb338-voice.spec.ts` (Playwright, default build and flavour).

## Still to do (#1537)

- [x] Crate around `Tb303` + tables, plus the C-ABI wrapper (`Openrb338Exports`):
      `openrb338/`.
- [x] Reference renders from openrb-338 compared with WASM output: bit-exact at
      44.1 kHz; divergences documented above.
- [x] Main-thread loader (#1728), worklet instantiation and the openrb voice
      route in `open303-processor.ts` (#1729).
- [x] Hold the previous note over a slide step for the openrb route
      (divergence 4): the slide arg on the note-on.
- [x] Send rest steps from RBS-imported patterns (divergence 2), live. The
      offline renders (freeze, stems, comparison harness) do not send them yet.
- [x] `isOpenrb338ModuleBundled()` is a build define (#1727 / #1730).
- [x] Offline render (`render303Offline*`) through the same module.
- [x] Bundling and notices (#1727); on by default, `HYPHON_OPENRB338=0` for a stub build.
- [x] Licence decision signed off (#1726, [openrb338-licensing.md](openrb338-licensing.md)): GPL-3.0-or-later, bundled by default.
- [x] Stem / WAV export through the selected 303 voice: the 303 parts render
  through `render303FreezeOffline` and fall back, reported, per part
  ([Stem / WAV export](#stem--wav-export)). The XM export's 303 instruments are
  one-shots of the selected voice ([XM export](#xm-export)).
- [ ] Owner listening check on the default build (a person, not CI).
- [x] A/B harness against the current voices on RBS patterns (#1543):
      `pnpm run compare:303`, results and priority in
      [303-voice-comparison.md](303-voice-comparison.md). On three real songs
      the openrb voice is 16–26 dB (frame LSD) from every existing voice, which
      sit in a separate cluster; the ReBirth-coefficient profiles are not closer
      to it than stock.
