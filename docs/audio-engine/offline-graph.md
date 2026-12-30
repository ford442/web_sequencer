# Offline Graph — one compiler for freeze, stems and preview

Design note for #1233. The live patch bay (#1038) already compiles a declarative
`AudioGraphConfig` into Web Audio nodes. This is the **offline half**: the same
compiler, the same patch and the same master loudness stage, rendered into an
`OfflineAudioContext`.

Before this, every bounce path built a private graph at a private rate — stem
export hardcoded 44100 while live playback followed the user sample-rate policy
(#1136), and the AI song preview was a disabled button.

```
live patch bay ──► compileOfflineGraph(rate)
                      ├─ track freeze          (freezeThroughPatch)
                      ├─ stem ZIP master       (masterChain: 'live-patch')
                      ├─ XM one-shots          (shared rate policy only, see below)
                      └─ AI song N-bar preview (renderAISongPreview)
```

## The compiler

`src/audio/offline/compileOfflineGraph.ts`

| Call | Use |
|------|-----|
| `compileOfflineGraph(options)` | Build the context + graph; the caller schedules sources and awaits `render()`. |
| `renderThroughOfflineGraph({ schedule, … })` | Compile, schedule, render. |
| `bounceBuffersThroughOfflineGraph({ buffers, … })` | Play finished per-track buffers through the patch's master chain. |

`compileAudioGraph` now takes a `BaseAudioContext`, so the offline path compiles
the *same* function the engine calls at startup — there is no second compiler to
keep in sync.

The patch defaults to the live one (`getActivePatchController()`), falling back
to Classic Electribe when the engine is not running.

## Sample rate

`resolveExportSampleRate(pref, liveSampleRate)` in `src/utils/audioContextPolicy.ts`
is the single rule:

| Policy (#1136) | Offline render runs at |
|----------------|------------------------|
| `44100` / `48000` | exactly that |
| `native` | `AudioContext.sampleRate` of the running engine — the rate the browser actually gave us, not the rate that was requested |
| `native`, engine not running | 44100 (`DEFAULT_EXPORT_SAMPLE_RATE`) |

Callers pass the live rate they recorded; nothing guesses. `ExportModal` offers
the three policy options directly and labels `native` with the resolved number.

### One context factory (#1345)

Nothing outside `src/audio/offline/createOfflineContext.ts` constructs an
`OfflineAudioContext`. Every bounce — this compiler, freeze, stem export,
pattern renders, multisample generation, resampling, `renderer.worker.ts` —
asks for one with `createOfflineContext({ channels, length | durationSeconds,
sampleRate? })` (or `createOfflineBuffer(...)` to wrap samples it already
has), so the two rules live in one place:

- **Rate** — an explicit `sampleRate` (a resample target, a source buffer's own
  rate) is taken verbatim; otherwise `resolveExportSampleRate` above decides.
- **Length** — whole frames, rounded *up*, never below 1.

A source-scan test (`createOfflineContext.test.ts`) fails on any new direct
`new OfflineAudioContext(...)` outside the factory.

## Master loudness

The live limiter/meter (#1095) is an `AudioWorklet` sitting last before the
destination. Offline, the graph compiles without that node (the compiler bridges
around it) and `applyMasterLoudnessOffline` runs the identical `TruePeakLimiter`
over the rendered mix with the persisted `LimiterSettings`. Same DSP, same place
in the chain, so the file matches the meters. `enabled: false` / `monitorOnly`
measure without touching a sample, exactly as they do live.

## Master PCF

`masterPcf` (post-pan, pre-limiter) is an AudioWorklet too, but unlike the
limiter it runs **inside** the offline graph: `compileOfflineGraph` builds a
`PcfEffect` on the offline context when the caller passes `masterPcf` (the
song's PCF lanes pre-timed on the render clock, plus any imported pattern PCF).
Otherwise it is bridged, which is how a transparent PCF sounds anyway.
`report.masterPcf` says which happened. See [master-pcf.md](master-pcf.md).

## WAM2 slots (ADR 0001)

| Package | Offline |
|---------|---------|
| Bundled fixtures (`hyphon.tone`, `hyphon.gain`) | `offline: 'native'` → mounted into the offline context and rendered |
| Community / official-SDK packages | `offline: 'unsupported'` → **bypassed**, reported, mix continues |

A bypassed slot is never replaced by a first-party engine. Every slot in the
patch produces a row in `OfflineGraphReport.slots` with a reason
(`offline-unsupported`, `not-allowlisted`, `catalog-unavailable`, `mount-failed`,
`no-plugin-in-slot`), which the AI preview panel renders as badges and the stem
ZIP writes into `metadata.json`.

Mounting checks `descriptor.offline === 'native' && descriptor.origin === 'bundled'`.
`descriptorFromCatalogEntry` already refuses to grant `native` to a community
package; the second check means a regression there still cannot put a
non-replayable plugin into a bounce.

## First-party engine nodes (patch bay Phase C)

`open303Voice`, `prophecyVoice`, `macroVoice`, `drumkitVoice`, `samplerVoice` and
`harmonizerBus` compile to the same `EngineVoiceSocket`s offline as live, along
with the strip nodes after them and any insert or send the user cabled there.
Nothing boots an engine in the offline context (no worklet, no second
hyphon_native heap); a renderer feeds a track's rendered audio in at its
engine node instead:

- `bounceBuffersThroughOfflineGraph({ voiceBuffers: [{ buffer, factory, voice }] })`, or
- `compiled.engineVoice(factory, voice)?.attach(source)` from a `schedule`
  callback (`freezeThroughPatch` passes the compiled graph through).

`OfflineGraphReport.engineVoices` lists every engine node with `fed` or
`silent`. A silent socket rendered nothing; it is never stood in for. A patch
without the requested node takes the buffer on `masterFxInput` instead.

One thing the patch does **not** carry: panel moves of a strip's level, drive
and pan are AudioParam automation on the live nodes, not config. Offline, the
strip compiles at its patch values (unity level, no drive, preset pan), so a
renderer whose buffer already has the track's volume and pan baked in should
keep entering at `masterFxInput` — which is what stem export still does.

### Macro parts

The macro engine is the one first-party engine whose *notes* render offline
through its own DSP rather than a generic oscillator: `renderSynthPattern` /
`renderSynthToBuffer` run the same `hyphon_native.st.wasm` on the calling
thread (`src/audio/offline/OfflineMacroEngine.ts` — no worklet, a private
instance) and feed the result in like any other rendered track, bit-identical
to the live part for the same events. See
[macro-voices.md](macro-voices.md#offline-freeze-stems-ai-preview-xm).

## Consumers

### Stem export

`exportStemsToZip` renders per-track stems at the resolved rate. The master stem
is that sum bounced through the live patch (`masterChain: 'live-patch'`, the
default for the library and for the export dialog), or — only when asked for —
the historical unlimited dry sum (`'dry-exclusive'`). `metadata.json` records
`routing`, `sampleRate`, `sampleRatePref`, `liveSampleRate` and the whole
`offlineGraph` report.

**303 parts.** SYNTH A / B on a `303-*` waveform and BASS 2 render through the
offline 303 engines at the export's rate, in the voice `model303` selects
(`src/utils/stemExport303.ts` → `render303FreezeOffline`), on the exact step
timeline, with the part's song-automation lanes as `paramSteps` and its drive
applied as the live strip's WaveShaper. Every engine plays rests and note lengths
as its live voice does (#1773). A part the engine cannot play (note FX, a
non-default filter / distortion stage, microtiming, ratchets) or a render that
fails keeps the generic per-hit synth, and `StemExportReport.voices303`
/ `metadata.json` → `voices303` records the route, the engine that sounded and
the reason per part. Details and the per-voice limits:
[openrb338-voice.md](openrb338-voice.md#stem--wav-export). The XM export's 303
instruments are one-shots of the same voices (below).

**Master ceiling.** A bounced master holds −1 dBTP (`loudness.ceilingDbtp`, or
the user's own lower ceiling) whatever the live limiter is set to: the graph's
loudness stage is always asked for an enabled, non-monitor-only limiter, and
`enforceMasterCeiling` (`src/utils/stemMasterGuard.ts`) then takes that stage's 8×
reading (or measures, when there is none), limits the master if it is still over,
and trims any remaining overshoot with a linear gain. `master.wav` is encoded from those post-limiter
samples; `metadata.json` → `master` (and `StemExportReport.master`) records
the true peak before and after, the clipped-sample count of the incoming sum,
the ceiling and the action taken. A dual-mono sum (left and right within one LSB
of the chosen bit depth) is written as a one-channel WAV (`stemChannels`).

**Fallback.** If the bounce fails the master is the dry sum under the same
ceiling, `routing` is `dry-exclusive-fallback`, and `routingNote` carries the
failure and the measured true peaks. `exportStemsDownload` takes a
`beforeDownload(report)` hook that runs after rendering and before the browser
download; the export dialog uses it to show the fallback — with the measured
true peak of the dry sum and of the file — and download only once the user
accepts. An explicit `'dry-exclusive'` master stays unlimited (`ceilingDbtp:
null`, `ceilingAction: 'unlimited'`), and the dialog labels it as such.

### Track freeze

`freezeThroughPatch({ durationSeconds, schedule, part303?, masterChain? })` in `trackFreezer.ts`.
The ❄ button of a pattern lane calls it for the synth parts ([audio-tracks.md](../audio-tracks.md#freeze))
with `masterChain: 'dry'`, which leaves out the master FX and the loudness stage: the clip plays back
through the live ones. The default, `'live-patch'`, prints them.
`schedule` places the generic synth's sources. A track that may be a 303 part
(SYNTH A / B on `303-*`, BASS 2) also passes `part303`: it then renders through the
voice it selected (`model303`) via `createStem303Renderer`, the stem export's route —
same engine resolution, knob mapping, rests, slides, lengths, lanes and drive — and
enters the master FX input as one buffer. Where the stem route keeps the generic
synth (note FX, microtiming, ratchets, a filter or distortion stage the 303 has none
of, a failed render) `schedule` runs instead, and `voices303` in the result says why,
as in the stem report. The Pyodide freeze helpers now default to the policy rate too,
rather than 44100.

### XM export

`exportSongToXM(..., options)` resolves one rate for the whole module and passes
it to every `renderSynthToBuffer` / `renderDrumToBuffer`. XM instruments are dry
one-shots — running them through the master chain would bake the send FX into
every sample — so XM shares the compiler's **rate policy**, not its master bus.
A 303 part's instrument (SYNTH A / B on `303-*`, BASS 2) is one note of the voice
`model303` selects (`src/utils/xm303OneShot.ts` → `render303FreezeOffline`), and
`voices303` in the result reports each one; per-note accent, slides, lengths and
rests do not fit the format
([openrb338-voice.md](openrb338-voice.md#xm-export)).

### AI song preview

`renderAISongPreview` (`src/utils/aiSongPreview.ts`) converts the pasted song
with the normal importer, renders the first N bars of each track, and bounces
them through the offline graph. 303 parts (SYNTH A / B on a `303-*` waveform,
BASS 2) render through the same offline 303 voice as the stems, and
`AISongPreviewResult.voices303` reports the route per part (#1773). Anything it
cannot play is a row in the report:
a sampler bank whose audio is TTS or a URL does not exist until import, so it is
listed as skipped rather than dropped. The modal plays the rendered WAV and
shows the skip rows plus any unsupported WAM2 insert.

### Song automation lanes

Stems, the AI preview and the 303 freeze play `SavedSongData.automationLanes`
(#1384). The lanes are resolved per 16th step by `laneResolver.ts`, the
resolver the live `AutomationScheduler` uses, and reach the renderers as
per-step params: `renderSynthPattern`'s `automation` (filter cutoff and
resonance, plus decay on 303 voices) and `Offline303PatternData.paramSteps`
(plain data, so a job crosses the worker boundary unchanged). On a 303 stem part
a step without a lane value plays the knob again, as live re-sends the knobs on
every note, and drive lanes reach the strip's WaveShaper. Gap note:
[303-render-vs-live.md](303-render-vs-live.md). Nothing is
scheduled against the `OfflineAudioContext`; the compiler's master bus never
sees a lane, except master PCF lanes. Those are pre-timed onto the offline
`masterPcf` stage (option `masterPcf`, `report.masterPcf`) by the live-patch
master stem and the AI preview. See [master-pcf.md](master-pcf.md). Each
consumer reports the routed lanes it cannot play. An automated track skips the
Pyodide freezer, which takes one param set per track, and renders per hit.
Real WebGPU high-fid renders an automated pattern through highfid-cpu. The
stem renderer's biquad also maps cutoff linearly (`× 8000` Hz), where the 303
worklet uses an exponential curve. That gap exists for static knob values too.
The 303 stem parts now render through the offline 303 engines, which closes it
for them; a part that falls back (see Stem export) still has it. Details:
[automation.md](../automation.md#offline-renders-stems-ai-preview-303-freeze).

## Not in this phase

- **Instrument slots offline.** Native WAM2 instruments mount and are exposed as
  `slotPlugins`, but nothing schedules notes into them yet; a freeze of a WAM2
  instrument track still renders whatever the sequencer path produced.
- **MP3 / other download formats.** WAV only; `lamejs` stays out until a format
  is explicitly requested.
- **Per-stem patch routing.** Stems carry their mixer strip ([mixer.md](mixer.md)) and no
  master FX by design; only the master stem goes
  through the patch. Feeding each stem in at its engine node (above) is the
  mechanism; it waits on the strip values travelling with the patch, and on the
  "Export Dry Stems" preset (per-track taps before master FX).
