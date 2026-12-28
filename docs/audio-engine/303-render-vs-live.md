# Rendered 303 vs live 303

Gap note for [#1773](https://github.com/ford442/web_sequencer/issues/1773):
rendered and exported 303 parts (stem / WAV export, `ai-song:render`, the AI
song preview, freeze, XM) did not sound like live playback. This page lists
what differed, what is now fixed, how it is tested, and what still differs.

Related: [303-authenticity-gaps.md](303-authenticity-gaps.md) (how far each
voice is from a real TB-303 — a different question),
[offline-graph.md](offline-graph.md#stem-export),
[openrb338-voice.md](openrb338-voice.md#stem--wav-export).

## How live plays a 303 part

What the reference is, traced through the code:

| Stage | Live behaviour | Source |
|-------|----------------|--------|
| Knobs | Every note re-sends cutoff (`Hz / 8000`), resonance (`Q / 20`), decay and volume (BASS 2 also accent and env mod). The step handler sends the volume on the step's frame, the others on the next block. | `playSynth` → `Open303Manager.apply*Params`; `useStepHandler` `applyBass2Params` |
| Lanes | The scheduler sends each 303 lane's value on every step it covers, clamped to 0–1, on the step's frame. | `AutomationScheduler._apply303Param` |
| Notes | A note-on on the step; its note-off `length` steps later, except a slid-into note, which gets none. A rest step sends nothing (rest records reach the openrb-338 voice only). | `playSynth`, `open303-processor.ts` `pushNote` |
| Note discipline | Every native 303 voice (open303 family, jc303, high-fid) runs behind `hyphon::MonoNoteEngine`: **a note-on while a note is held releases it first**. The engine never sees a note-on with its gate open, so it **retriggers and never glides**, whatever the slide flag. | `emscripten/core/voice.h`, `NativeVoice<MonoNoteEngine<…>>` in each wrapper |
| VCA | open303 family: `volume × envLevel` (#1578) — a note decays on through rests. High-fid: `volume`, no envelope gate. | `open303_wrapper.cpp`, `highfid303_wrapper.cpp` |
| Strip | voice → dry (1 − drive) / wet (drive) into a fixed `makeDistortionCurve(100)` `WaveShaperNode` (no oversampling) → level → pan → master. Drive is set with every note: the step's drive, else the part's DRIVE knob; a drive lane on every step. | `engineStrips.ts`, `Open303Manager.setDrive`, `playSynth` |

openrb-338 is the exception: it has its own gate, plays ReBirth rest steps and
glides on a flagged note-on ([openrb338-voice.md](openrb338-voice.md)).

## What differed, and the fix

| # | Gap (before) | Effect | Fix |
|---|--------------|--------|-----|
| 1 | **Any rest or note length sent the part to the generic synth** on every voice but openrb-338 (`a rest would sustain`). AI songs are sparse, so in practice every stock / character / high-fid 303 part of an `ai-song:render` played through a biquad + ADSR oscillator. | The whole timbre: filter, resonance, accent, envelope. The main cause of #1773. | Since #1772 the Open303 port's VCA follows the envelope as live does, so a rest is simply no note-on. The grid engines now play rests and note lengths (`playGridPattern`); `assertGridPattern` is gone. |
| 2 | **Slide steps glided offline** (no note-off before the slid-into note-on, gate still open). | Pitch on every slide step; live never glides on these voices. | `playGridPattern` releases the held note before every note-on, as `MonoNoteEngine` does. The GPU shader gets `slide: false` and sends rest / gate patterns to highfid-cpu. |
| 3 | **Drive ignored** — knob, per-step drive and drive lanes (reported as not rendered). | Missing saturation / level squash on driven parts. | `applyOpen303StripDrive` (`src/audio/offline/open303StripDrive.ts`) runs the strip's crossfade + exact `WaveShaperNode` curve lookup after the engine; `stripDriveChanges` sets it per step as live does. Drive lanes now report as played. |
| 4 | **Lanes held their last value** where live returns to the knob (a pattern-scoped lane in song mode, a clip that ends). | Cutoff / resonance / decay stuck after a lane ends. | `knobsOnNoteSteps`: on a note step with no lane value, the knob comes back, as `apply*Params` re-sends it. Lane values are clamped to 0–1 like the scheduler. |
| 5 | **The AI song preview** rendered every 303 part through the generic synth. | Preview ≠ export ≠ live. | `renderSongPreview` uses the same `createStem303Renderer`; its result carries `voices303`. |
| 6 | **Freeze** (`freezeThroughPatch`) rendered every 303 part through the generic synth. | A frozen 303 track did not sound like the live part or its stem. | `freezeThroughPatch` takes the track as `part303` and renders it with `createStem303Renderer` at the freeze's rate; the result carries `voices303`. A part the stem route keeps on the generic synth keeps it in the freeze, with the same reason. Freeze is a user action: the ❄ button of a pattern lane in ARR renders the part this way and puts it on an audio track ([audio-tracks.md](../audio-tracks.md#freeze)). |
| 7 | **A volume lane was not held for its step** ([#1820](https://github.com/ford442/web_sequencer/issues/1820)). Steps are posted 40–150 ms early and the knob re-send had no time, so the next note's VOLUME knob replaced the lane's value on the step still sounding. (The lane also turned the strip gain, squaring it, until #1824.) | Up to about 4 dB per step against the stem. | The volume is re-sent on its step's frame (`volumeAt`), ahead of the lane's record for that frame, which wins. A lane turns the voice only; the strip gain stays the mute. |

Unchanged, and already matching: knob scaling, accent above velocity 100,
BASS 2 at `playSynth`'s default velocity (always accented), TUNE, the exact
step grid, lane interpolation (both sides use `laneResolver`), the export rate.

## How it is tested

- **Live event path vs the stem route** — `emscripten/tests/tb303_live_event_dump.cpp`
  plays a bassline (rests, two slides, a note held into the next, accents,
  decay / cutoff / resonance / env-mod lane changes) through
  `open303_push_event` + `open303_render`, i.e. the worklet's own path with
  `MonoNoteEngine`, for stock-open303, 1ink303-v1 (saw drive) and raveolution
  (square, 48 kHz). `open303LiveEventParity.test.ts` renders the same pattern
  the way the stem export does and compares per-step level (≤ 0.1 dB), per-step
  brightness (≤ 0.25 dB), per-step pitch (≤ 0.75 %, an eighth of a semitone)
  and the silent runs (≤ 4 frames). Measured worst case: 0.021 dB, 0.082 dB,
  0.26 %, 1 frame. A control renders the pre-fix gliding loop and shows the
  pitch check fails on the slide steps. `pnpm run test:native` regenerates the
  fixture and fails if the C++ voice drifts from it.
- `Offline303GridPattern.test.ts` — rests, gates, slides and ReBirth rests on
  the Open303 port and highfid-cpu equal a hand-driven `MonoNoteEngine`
  reference bit for bit; every model id renders rests; gpu-highfid routes them
  to the CPU engine.
- `stemExport.voice303.test.ts` — rests / lengths / held notes render through
  the 303 route on every voice; a stem with rests, a slide and DRIVE equals
  `renderOffline303Pattern` + the strip drive bit for bit at 44.1 and 48 kHz;
  drive lanes are reported as played.
- `stemExport303.liveParity.test.ts` — knob re-send, drive changes, and the
  WaveShaper lookup against the spec.
- `aiSongPreview.test.ts` — a 303 part in the preview goes through its voice.
- `volumeLane.parity.test.ts` — the step handler's own records for a volume lane, replayed as the worklet
  applies them at 40 and 150 ms lookahead, are within 0.1 dB per step of the stem on all three voices.
- `trackFreezer.voice303.test.ts` — a frozen 303 part (SYNTH A / B, BASS 2; Stock Open303 and
  high-fid CPU) is the stem of the same part sample for sample, lanes included; each stem fallback
  (note FX, microtiming, ratchet, foreign stage, failed or non-finite render) keeps the generic
  `schedule` and reports its reason in `voices303`; a track that is not a 303 part is `schedule` alone.
- `ArrangementView.freeze.test.tsx` — the ❄ button calls `freezeThroughPatch` with `part303` and shows
  the reason when the part kept the generic synth. `freezeTrack.test.ts` — the clip it makes is the stem
  of the part, and plays where the pattern plays. `tests/track-freeze.spec.ts` checks both in the built
  app, against the exported stem and the output of the clip worklet.
- Stock (non-303) parts are untouched: `stemExport.voice303.test.ts` "what is
  not a 303 part is untouched" and the full unit suite.

## What still differs from live

| Gap | Why it is left | Effect |
|-----|----------------|--------|
| **jc303 offline is Stock Open303 coefficients** | No TS / offline port of rosic Open303; reported per part as `degraded` in `voices303`. | jc303 parts render with the open303-family filter. |
| **No glide on 303 slides, live or offline** (except openrb-338) | This is live behaviour (`MonoNoteEngine` retriggers), now matched. Making slides glide is a live change to the native voices (`hyphon_native`, needs `build:emcc`), not a render fix. | Slide flags only change the next note's note-off, not the sound. Worth its own issue if slides should glide. |
| **Pan** | Stems are dry and centred by design for every track ([offline-graph.md](offline-graph.md)); the 303 strips' pan (BASS ±0.2 by default) is not in the stems or the dry master. | Stereo placement only. |
| **Knob re-send timing** | Live, `apply*Params` posts cutoff, resonance, decay (BASS 2 also accent and env mod) without a time, so they land when the message arrives — up to the scheduler's lookahead before the note. Offline applies them on the note's frame. VOLUME (#1820) and every knob where a [parameter lock](../automation.md#parameter-locks) starts or ends are posted with the step's time and land on its frame live as well. | The previous note's tail can take the next note's knobs; with a lane on one of these, its value is replaced for that tail on every step a note follows. Measured on a full-range fade: up to 0.27 dB per step (cutoff), 0.65 dB (resonance), under 0.1 dB (decay). |
| **Microtiming, ratchets, note FX** | Not a one-note-per-step grid; the part keeps the generic synth and `voices303` says why. | Those parts. |
| **8 s held-note release** | `MonoNoteEngine` releases a note held 8 s; that only closes the gate, which nothing audible reads. | None. |
