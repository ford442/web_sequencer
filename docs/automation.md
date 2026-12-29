# Automation + RBS Import Notes

This document summarizes the current automation architecture and how `.rbs` data is mapped into Hyphon playback state.

## Architecture overview

- `src/importers/rbs/RbsParser.ts` parses `.rbs` binary data into `RawRbsData`.
- `src/importers/rbs/RbsImporter.ts` converts `RawRbsData` into `HyphonSong`:
  - 16-step TB-303/drum patterns are expanded to 32-step Hyphon patterns by default.
  - PCF data can be converted into automation lanes or preserved as `song.pcfFilter` (`importPcfAsFilter`).
  - Supported automation parameters are mapped to Hyphon targets (`synthA`, `synthB`, `master`).
- `src/audio/automation/AutomationScheduler.ts` schedules lane values to engine targets at audio-clock time.
  - `scheduleFromLanes()` handles step-indexed lanes from app state/import; `scheduleStep()` is what playback calls, with the step's [parameter locks](#parameter-locks) ahead of the lanes.
  - `scheduleFromTrakEvents()` handles RBS TRAK tick events.
  - Open303 parameters are applied through `Open303Manager.scheduleParamAtTime()` per voice (`lead303`, `bass1`, `bass2`).
- WAM2 parameters use `target: 'wam'` and `parameter: '<slotId>/<paramId>'` via `AutomationScheduler.setWamHost()`.

## Lane value invariant

`AutomationLanePoint.value` (and therefore every `UnifiedAutomationLane` /
`HyphonAutomationLane` point) is **always normalized to [0, 1]**, whatever the
source (`rbs`, `recorded`, `ai`, `manual`) and whatever the target.

`originalRange` is **display metadata only** — the parameter's real-world range
(`[0, 127]` for RBS knobs, `[80, 12000]` Hz for a WAM cutoff) so the UI can show
a value a user recognises. It must never be used in scheduling arithmetic;
denormalizing with it at schedule time pins the applied parameter at its
maximum. `AutomationScheduler.scheduleFromLanes` enforces this with a dev-only
assertion that rejects out-of-range point values instead of scheduling them.

Consumers convert 0–1 into engine units themselves (e.g. PCF cutoff 0–1 → Hz via
`20 × 1000^v`, PCF resonance 0–1 → 0–127).

## Parameter locks

A step can remember knob values (the Electribe's *motion sequence*, Elektron's
*parameter locks*). A lock is `{ step, target, parameter, value }`; the value is
the **knob position, 0–1**, like a lane's. Locks belong to the pattern slot, not
to the song: `PartSequence.locks` holds one lane per parameter,
`{ [parameter]: { values: (number | null)[], smooth?: true } }`, and the target
is the part the sequence belongs to (a sampler slot has locks per bank). Copying,
chaining and switching slots therefore carries them, and so does everything that
stores a `PartSequence`. Code: `src/sequencer/paramLocks/`.

### Lock, clip lane, song lane, patch

For the length of its step a lock wins over every lane that drives the same
engine parameter (`cutoff` and `filterCutoff` are one parameter). The order is
**lock → clip lane → song lane → patch**. On the step after, the parameter goes
back to its lane, or to the patch when it has none, on a rest too. Stopping on a
locked step puts the patch back. Locks are part of the pattern, so they play with
automation playback off as well.

There is no second scheduler. `LockLayer` (`src/audio/automation/lockLanes.ts`)
puts a step's locks ahead of the lanes, and `AutomationScheduler.scheduleStep()`
sends them where lanes go: `Open303Manager.scheduleParamAtTime()` at the step's
audio time. Offline, `withLocks()` puts the same layer on the render's timeline.

- **303 voices** get cutoff, resonance, decay, env mod, accent, volume and drive
  per step, during a held note as well.
- **Every other voice, drum and sampler bank** reads its knobs when a note
  starts, so a lock there is heard only by a note on its step.
- **Smooth** (per parameter) glides in a straight line from one lock to the next,
  one value per step. It does not glide across the loop point.

### Setting them

| Do this | To |
|---------|----|
| Hold a step for half a second, let go, turn knobs | Lock those knobs on the step. The step stays held: click other steps to add or drop them, **Escape** or DONE ends |
| Hold a step with a finger and turn a knob with another | The same, for as long as the finger is down ([MOBILE_UX.md](ui/MOBILE_UX.md#touch-on-steps)) |
| Hold **Enter** or **Space** on a focused step and turn a knob (also a mapped MIDI knob) | The same, for as long as the key is down |
| **REC + PLAY** and turn a knob | Write a lock on each step it crosses while it is held (motion record) |
| **Delete** while a step is held, CLEAR STEP | Clear the locks on the held steps |
| × ALL next to a parameter, CLEAR PATTERN | Clear that parameter's locks on every step; clear every lock of the pattern |

The knob edits the lock and never the patch; on release it shows the patch again.
A knob locks **its own part** at the held step number, whichever row the step is
on, so one held step can lock the filter of SYNTH A and the tune of the kick.
Locks need no note, and deleting a note leaves them; clearing the pattern clears
both. Motion record writes only while the pattern on screen is the one playing.
A parameter armed for lane recording records into its lane instead.

Steps with locks have an amber mark (`data-locks`), held steps an amber outline
(`data-held`), and locked knobs an amber ring at the locked position
(`data-lock`). Holding and playing set these attributes through refs; React
renders a step again only when its locks change. Undo, the change history
(*lock Cutoff on 2 steps*) and collab peers treat a lock like a note: two people
locking the same knob on different steps keep both.

### Where they go

| Goes to | Locks |
|---------|-------|
| Freeze, stems, mix, video, `ai-song:render`, AI preview | Played. 303 parts through the freeze renderer's `paramSteps`; other voices note by note. What a renderer has no stage for is in the automation report, as for lanes |
| AI song | `locks` on a pattern, or top-level beside `tracks`, in v1.1 ([ai-song-format.md](ai-song-format.md#locks)) |
| Session pack | `locks` on a pattern, from format version 5 |
| `.rbs`, song mode | CUTOFF, RES, ENV MOD, DECAY and ACCENT of the two TB-303 parts, as knob moves on the TRAK track (and a move back on the next step) |
| `.rbs`, everything else (see [the whole table](#what-rbs-can-and-cannot-carry)) | Not mapped, and listed in the export's warnings: pattern mode (a ReBirth pattern has no knob data), VOLUME and every other knob, the drum machines |
| `.xm` | Not mapped: instruments are one-shot samples, which cannot carry them |

**Not lockable:** BASS 2 WAVE, and what is not a knob of one of the eight parts
(master, PCF, mixer strips, WAM parameters, the Prophecy panel). They have lanes.
**Not rendered offline:** locks on a sampler bank that needs the Rubber Band vocal
host, which takes one set of knobs per part; the export report says so.
Copying a *range of steps* (Ctrl/Cmd + C) copies notes only.

## Modulators

A modulator moves a knob on its own. A song has up to 8 **sources**, each with up
to 4 **destinations** `{ target, parameter, depth }`; `target` and `parameter` are
an automation lane's, and `depth` (−1…1) is in lane values. They are saved as the
optional `modulation` of the song (`src/types/modulation.ts`); a song without it
is saved, played and rendered as before. Code: `src/audio/modulation/`.

### One rule

```
value = clamp(base + Σ(source × depth), 0, 1)
```

`base` is what plays the parameter on that step without modulators: the lock,
else the clip or song lane, else a ReBirth song's TRAK event, else the knob. Modulation
is the last layer and only reads: the knob, the lane and the lock keep their values.
A knob turned while it is modulated is the new base from the next step on.
Modulators play with automation playback off, as locks do. A source that is off, or
a destination at depth 0, moves nothing and sends nothing.

### Sources

| Source | Output | Settings |
|--------|--------|----------|
| `lfo` | −1…1 | `shape`: `sine`, `triangle`, `saw`, `square`, `sh` (sample and hold), `custom` (drawn, `customLfoShape`, 0–1 with 0.5 neutral). `sync`: `division` from `1/32` to `8 bars`, or `rateHz` 0.01–40. `phase` 0–1. `reset`: `free` runs along the song, `pattern` starts over on the pattern's first step, `note` on each note of `resetTrack` |
| `follower` | 0…1 | `track` whose mixer strip it follows, after the fader; `gain`, `attackMs`, `releaseMs` |
| `random` | −1…1 | A new value on every step; `smooth` 0 jumps, 1 glides through the whole step |

A synced LFO's phase comes from the position in the song, not from a running
oscillator, so it is the same on every bar, after a seek and at every tempo. Swing
and tempo changes move it with the steps. Every random value comes from the song's
`seed`, the source's `id` and the step: the song plays the same each time, and its
bounce is what was heard. While a pattern plays, the position counts from PLAY.

### Scheduling

`ModulationLayer` runs where the locks do. `AutomationScheduler.beginStep()` moves
it to the step and `scheduleStep()` puts its values in place of the bases, as points
inside the step, each on its own audio frame. There is no timer and nothing per sample.

- **303, Prophecy, master PCF**: one point per 64 frames (at 48 kHz) at most, in the
  engine's batched event records. A voice's ring holds 256 records, notes included,
  and the clock runs up to 150 ms ahead, so the modulated parameters *of one voice*
  share 160 of them: about 70 points a step for one parameter at 120 BPM, 18 each for
  four.
- **Macro voices**: one message per parameter and step, with all its points.
- **Mixer strips**: a point per 10.7 ms; the strip glides over 10 ms anyway.
- **Every other voice** takes cutoff and resonance when a note starts, as with a lane,
  so a held note does not move.

`setValueCurveAtTime` is not used: these parameters are worklet records, and on a
strip's `AudioParam` a note or an edit inside a curve would throw.

A **follower** cannot be known ahead. What it moves is left out of the step and sent
by `FollowerPlayer` every 10 ms from a tap on the strip (`MixerHost.tap`), so it is
10–20 ms behind the sound it follows, and coarser when the tab is in the background.

Offline, `withModulation()` puts the same layer on the render's timeline, and stems,
mix, freeze, video and AI preview play the same points. For a follower,
`prepareSongParts()` first renders the followed track through its strip and reads its
level every 10 ms. That pass hears the other modulators but no follower, so a follower
of a track that another follower moves differs from live. The AI preview keeps
followers at rest.

### Setting them

**MOD** in the transport opens the panel: a row per source. **ASSIGN** on a source
folds it into a bar; then every knob, mixer fader and master PCF knob you turn is a
destination, and how far you turn it is the depth. The knob itself stays put
(`src/sequencer/modAssign.ts`). A control that cannot be modulated says so and does
not move. **DONE** or **Escape** ends it. ADD in the row lists every parameter, those
without a knob too.

A modulated knob has a pink ring over the range it can reach and a dot where it is
now (`KnobModRing`). The arc is an SVG over the knob and the dot a layer that only its
transform moves: the knob's canvas and GPU slot are not drawn again. The frame loop runs
only while a modulated step plays, and a knob nothing modulates mounts nothing.

### What they cannot move, and where they do not go

- **Not modulatable**: what has no lane that plays (drum and sampler knobs, attack,
  sustain, pitch; use the channel's strip), note FX parameters, the 303's `slide`, WAM parameters.
- **Not rendered offline**: what a lane is not ([below](#offline-renders-stems-ai-preview-303-freeze)),
  and the Prophecy parameters. The export report says so.
- **`.rbs` and `.xm`** cannot carry them; both exports warn.
- **AI song**: optional `modulation`, in the saved form ([ai-song-format.md](ai-song-format.md#modulation)).
- The LFOs that were there before (sampler, voice designer, engine fields) are separate and unchanged.

## TB-303 routing

`RbsImportOptions.tb303ATarget` / `tb303BTarget` (defaults `partA` / `bass2`) are
the single source of truth for which Hyphon voice a TB-303 track drives.
`resolveTb303Target()` in `importers/rbs/importOptions.ts` resolves the option to
a lane target, and notes (`patternConversion`), converted lanes + PCF lanes
(`automationConversion`) and sub-step TRAK events (`resolveTrakParamMapping`,
which defaults to `DEFAULT_RBS_IMPORT_OPTIONS`) all resolve through it — so a
track's notes and its knob automation always land on the same voice.

## Mixer lanes

`mixGain`, `mixPan`, the sends and the EQ bands drive a channel's strip on the synth,
bass, drum and sampler targets: [audio-engine/mixer.md](audio-engine/mixer.md#automation).
The drums and the sampler have no other lanes.

## Master lanes

The scheduler's `master` target only reaches the master PCF (`PcfEffect`, the
`masterPcf` patch-bay node between Master Pan and the limiter — see
[audio-engine/master-pcf.md](audio-engine/master-pcf.md)): `pcfCutoff`,
`pcfResonance` and `pcfEnvAmount`. A cutoff lane engages the filter on its own,
so default RBS imports (lanes, no `pcfFilter`) are audible. The importer therefore does not emit
`master.tempo`, `master.swing`, `master.volume` or `master.drumPcfModulation`
lanes — there is no audio-clock endpoint for them, and they would schedule into
a no-op. Tempo/swing are applied from `song.tempo` / `song.swing`, and the raw
values remain in `song.rbsMetadata` (`automation`, `pcfSettings`).

## Practical importer behavior

- Imported RBS automation points are normalized to `0..1`, sorted, quantized (default 16th), and de-duplicated by step.
- PCF target mapping (via the tb303A/tb303B routing options; `bass2` names the
  knobs `cutoff`/`resonance` as `Bass2Params` does):
  - `tb303A` → `<tb303ATarget>.filterCutoff` (default `synthA`)
  - `tb303B` → `<tb303BTarget>.cutoff` (default `bass2`)
  - `drums` → not converted (no endpoint); kept in `song.rbsMetadata.pcfSettings`
- If no automation lanes remain after conversion, `song.automation` is omitted.

## What `.rbs` can and cannot carry

Every lane, setting or track the file cannot hold gives one warning that names
it: in the **ReBirth export** dialog after Export .rbs, in the report of
`ai-song:render` (`.rbs export: …`), and in `report.exports.rbs.warnings`. A
setting at its default, or on a part with no notes, has no warning.

| In the song | In the `.rbs` |
|-------------|---------------|
| Notes, rests, accent and slide of SYNTH A and of SYNTH B (or BASS 2 when SYNTH B is silent) | Yes, on the two TB-303s |
| Kick, snare, closed and open hat steps | Yes, on the TR-808 or TR-909, whichever kit is loaded at export |
| Tempo, shuffle, song order, loop bars | Yes (tempo lanes: no) |
| 303 knobs: cutoff, resonance, env mod, decay, accent, saw / square | Yes. One setting per part: pattern slots that recall other knobs are warned |
| Mixer level, pan and delay send; synth pan; 303 distortion on/off; drum level | Yes: [the mapping](#mixer-and-drum-knobs) |
| Lanes and clip lanes, **song mode**: 303 cutoff, resonance, env mod, decay, accent, volume, drive (as on/off); `mixGain`, `mixPan`, `mixDelaySend` of the 303s and drums; master PCF cutoff, resonance, env amount | Yes, as knob moves where the lane moves the knob in Hyphon, inside the 16 steps each bar holds. PCF moves are heard only if the PCF is switched to a device |
| Any other lane; a switched-off lane; every lane in **pattern mode** | No: a ReBirth pattern holds no knob moves |
| Parameter locks | [Where they go](#where-they-go) |
| Distortion amount and shape, delay time and feedback, filter type, EQ, reverb send, mute, solo, master compressor | No |
| Drum pitch, decay, tone, noise changed from the kit; per-step velocity (drums), probability, pan, sends and other step fields | No |
| Note effects, sampler, Prophecy, audio tracks, plugins, patch bay | No |
| 32-step patterns | Squeezed into 16 steps: half the time, odd-step notes dropped |

### Mixer and drum knobs

ReBirth has four mixer channels (two 303s, TR-808, TR-909). 100 is what a new
ReBirth song holds, so it stands for Hyphon's unity. The laws are the engine's,
as OpenRB-338 reads them (`src/importers/rbs/mixerExport.ts`).

| Hyphon | ReBirth knob | Law | Approximate where |
|--------|--------------|-----|-------------------|
| Fader / `mixGain` of a 303 | Channel level | 100 at 0 dB, one step per 0.37 dB; −60 dB is 0 | Nothing: Hyphon's +6 dB is 116 |
| Fader / `mixGain` of a drum, and its VOLUME against the kit's | That instrument's LEVEL | amplitude goes with the knob squared: `100·√volume·10^(dB/40)` | Tops out at 127 (≈ +4 dB), with a warning |
| Strip pan plus synth / drum pan, `mixPan` | Channel pan | −1 → 0, 0 → 64, 1 → 127 | ReBirth's pan law turns the far side down, not equal power |
| Delay send, `mixDelaySend`; DELAY MIX of a non-303 synth | Channel delay send | 127 is unity, the level knob's curve | ReBirth's delay is not Hyphon's |
| 303 DRIVE or a distortion source, `drive` lane | Channel distortion switch | on when above 0 | Amount and shape are not per channel in ReBirth |

One knob for several drums: pan and delay send belong to the whole machine, and
the TR-909 has one LEVEL for both hats. They are written when every drum with
notes agrees, and named in a warning when not. Settings of a part with no notes
are not written. Knob events kept from an imported `.rbs` win over these
settings, with a warning where the two differ.

Tests: `src/__tests__/RbsExportCoverage.test.ts` runs a lane for every
automatable parameter the app defines and fails if one is neither in the file
nor in a warning. `openrb338/tests/rbs_export.rs` reads the exports back with
OpenRB-338's own parser.

## Offline renders (stems, AI preview, 303 freeze)

Bounces play the same lanes as live playback (#1384). There is one resolver,
`src/audio/automation/laneResolver.ts`, and both sides read through it:

- **Live:** `AutomationScheduler.scheduleFromLanes` schedules
  `resolveLaneValuesAtStep()`; the step handler's per-note overrides use
  `resolveParamAtStep()`.
- **Offline:** `src/audio/offline/offlineLaneAutomation.ts` resolves the lanes
  onto the render's flat step axis with `resolveLaneTimeline()` — global step
  `g` plays pattern step `g % stepCount`, and in song mode pattern-scoped lanes
  follow `measure % 8` — then converts them for each renderer.

The rules: a lane plays when enabled and in scope; it is read at the pattern
step; a value outside `[0, 1]` is rejected in dev and clamped otherwise; the
first lane per `target:parameter` with a value wins the step.

| Renderer | What plays | Units |
|----------|------------|-------|
| `render303FreezeOffline` / `render303Offline*` (open303, jc303, highfid-cpu) | `Offline303PatternData.paramSteps`: cutoff, resonance, decay, envMod, accent, volume, set as each step starts and held | The normalised values the worklet gets live |
| `gpu-highfid` | An automated pattern renders through highfid-cpu: the shader takes one param set per pattern | — |
| Stems + AI preview (`renderSynthPattern`) | Filter cutoff + resonance; decay on 303 voices. 303 voices move the filter on every step of a held note, as the scheduler does; other voices keep the value the note started with, as the per-note override does | `× 8000` Hz / `× 20` on every voice — the CUTOFF / RES knob scale, which is what `playSynth` applies to a lane live (oscillator voices included) |

What a renderer cannot play is reported, never dropped: `StemExportReport.automation`
(also in the ZIP's `metadata.json`, and a toast), and `AISongPreviewResult.automation`
(the preview's "Not in this preview" list). Not rendered offline:

- `drive`, `tune`, `abMix`, `slide` on the 303 freeze path — the offline engines
  have no such stage.
- `volume`, `envMod`, `accent`, `drive` on the stem path — the stem renderer
  plays a filtered oscillator with no stage for them (not even the knob value).
- Macro voices' filter lanes.
- **Master PCF lanes** on a render without the master chain: per-track stems,
  the dry-exclusive master stem, the 303 freeze. The live-patch master stem and
  the AI preview *do* play them, through an offline `masterPcf` stage fed by
  `resolveMasterPcfTimeline` ([master-pcf.md](audio-engine/master-pcf.md#offline-stems-ai-preview)).
- XM export: instruments are one-shot samples, which cannot carry automation.

Unrouted targets (drums, sampler, `filterMode`, `waveform`, `pitch`, delay) are
out of scope here; see #1387.

**Null steps.** An authored `null` is "no point", not "back to the knob": once
a lane has a point, every step has a value. Before the first point the lane
holds that point's value, after the last it holds the last, and an interior
run of nulls follows the lane's interpolation (`step` holds, `linear` /
`smooth` glide across). Live and offline resolve it identically
(`interpolateLaneAtStep`); `automationRenderParity.test.ts` pins it. To let the
knob through for part of a pattern, split the movement into a pattern-scoped
lane instead of padding with nulls.

## Testing touchpoints

- `src/__tests__/RbsParser.test.ts` validates sample-file parse + parse→convert flow.
- `src/__tests__/RbsImporter.test.ts` validates pattern/automation/PCF conversion behavior.
- `src/__tests__/AutomationScheduler.test.ts` validates TRAK/lane scheduling and Open303 param routing.
- `src/__tests__/laneResolver.test.ts` checks live/offline parity: the fixture lanes resolve to exactly what the scheduler schedules.
- `src/__tests__/offlineAutomation.freeze.test.ts` is the spectral golden: a frozen 303 gets brighter and darker with the cutoff lane on every engine family; a flat render does not move.
- `src/utils/__tests__/offlineAutomation.preview.test.ts` and `stemExport.automation.test.ts` cover the preview and stem paths.
- `src/audio/automation/__tests__/paramLocks.parity.test.ts` pins lock-over-lane precedence, live against offline on every step, and an exported 303 part with cutoff locks on steps 1, 5 and 9 against the values the live scheduler sends, sample for sample.
- `src/sequencer/paramLocks/__tests__/` covers lock edits, knob scales, the hold gesture and motion record; `src/__tests__/paramLocks.formats.test.ts` the AI song and `.rbs`; `tests/param-locks.spec.ts` hold-step + knob in a browser, by mouse and by touch.
- `src/__tests__/automationRenderParity.test.ts` checks a filter sweep and a resonance climb on synthA / synthB / bass2 reach the stem renderer at the Hz / Q live `playSynth` plays, for the Web Audio, rust, cpp, dwgs and 303 voices and all three interpolations, and lists the routed lanes the stem render still reports as not rendered.
