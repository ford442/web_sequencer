# Audio recording (#1498, #1812)

Recording an input into a lossless file, with the context frame of its first
sample, so a take can be placed on the clock the notes use.

**Status: P4.** The path from the input to a lossless file (#1498), and on it
recording onto the timeline (#1812): metronome, count-in and tap tempo; takes
placed on audio tracks, with loop and punch; the latency measured per input;
take lanes and comping. #1812 supersedes
[#1797](https://github.com/ford442/web_sequencer/issues/1797), which was closed
without this. Audio clips, their player and their stems are in
[audio-tracks.md](audio-tracks.md) (#1629).

| Phase | What | Where |
|-------|------|-------|
| #1498 | Input picker, take ring, WAV / RF64 writer, recovery, sampler REC | [Path](#path) to [Sampler](#sampler) |
| #1812 P1 | Metronome, count-in, tap tempo | [below](#metronome-count-in-tap-tempo-srcaudiometronome) |
| #1812 P2 | Takes on the timeline, loop recording, punch | [below](#onto-the-timeline-srcaudiorecordingtimeline) |
| #1812 P3 | Latency calibration | [below](#latency) |
| #1812 P4 | Take lanes, comping | [below](#take-lanes-and-comping) |

## Path

```
getUserMedia (raw constraints) ─▶ MediaStreamAudioSourceNode ─▶ recorder-processor ─▶ muted gain ─▶ destination
                                                                  │ take ring (SAB)     or chunks on a port
                                                                  ▼                      handed to the worker
                                                        take writer worker (FileSystemSyncAccessHandle)
                                                                  ▼
                                                   OPFS takes/<id>.wav  +  takes/<id>.json
```

- **The page holds none of the audio.** It allocates the ring and wires the
  nodes. The worklet writes into the ring; the worker drains it every 20 ms.
  Without cross-origin isolation (no SharedArrayBuffer), the worklet posts
  8192-frame chunks on a `MessagePort` whose other end was transferred to the
  worker, so the frames still never reach the main thread. Measured in
  Chromium: a 40 s stereo take (15.4 MB on disk) moved the main-thread heap by
  at most 46 KB.
- **Its own worker and heap.** The recorder is TypeScript in its own worker,
  not part of `hyphon_native.wasm`, the same split as Rubber Band and
  `mix_bus.wasm`. Nothing in the voice module's `AudioWorkletGlobalScope`
  changes.
- **No MediaRecorder.** A browser without what this needs (a secure context,
  `getUserMedia`, AudioWorklet, Workers, OPFS, and in the worker
  `createSyncAccessHandle`) gets `RecordingUnsupportedError` with the reason,
  and the sampler shows `Rec unsupported: <reason>`. Firefox throws when an
  input at another rate than the context is connected; that is reported the
  same way.

## Input (`src/utils/audioInputDevice.ts`)

- **Constraints**: `echoCancellation`, `noiseSuppression` and
  `autoGainControl` false, `channelCount: { ideal: 2 }`, and `deviceId:
  { exact }` for a chosen device. A take records 1 channel when the track
  reports 1, else 2.
- **What the browser kept**: `openRecordingInput` returns
  `track.getSettings()` and `keptProcessing`, the processing the browser left
  on although it was asked off. The picker shows the settings line; the
  sampler's status names what was kept.
- **Picker**: the Engine HUD (Ctrl/Cmd+Shift+E, or `?hud=1`) has **Audio
  input** beside **Audio output**. **List inputs** opens the input with the
  recording constraints (which also grants device labels), reads its settings
  and closes it. The choice is stored under `hyphon.audioInputDevice` by group
  id and label, with the last device id as a hint. A stored device that is
  gone opens the default input and says so (`fellBackToDefault`).
- `requestAudioOutputPermission` (audioOutputDevice.ts) still opens an
  unconstrained stream only to unlock output labels. A take never records
  through it.

## The take ring (`src/shared/rt/takeRing.ts`)

One SharedArrayBuffer, single producer (worklet), single consumer (worker):
a 64-byte header (`written`, `read`, `dropped`, `state`, `channels`,
`capacity`, and float64 `startFrame` / `endFrame`), then interleaved float32
frames. Four seconds at the context rate, rounded up to a power of two.

- **Tag**: `startFrame` is the context frame of the first captured sample,
  written before the first `written` store.
- **Full ring**: a block that does not fit is dropped whole and counted, and
  so is every block after it until the worker frees space. The worker reads
  `dropped` before `written`, so every frame a drain returns is older than
  every drop it reports. It writes the frames, then the drops as silence, so
  the take keeps its length and its timing. `droppedFrames` is in the take's
  metadata.
- Counters wrap as int32 and are compared with wrapping arithmetic.

## The worklet (`src/audio-worklets/recorder-processor.ts`)

`start { atFrame? }` and `stop { atFrame? }` are context frames; without one,
the next block. Capture is sample-exact inside a block. A stop that arrives
after its frame still ends the take on that frame: the worklet reports
`endFrame`, and the writer trims the frames captured past it. A stop before the
start is an empty take. The worklet posts `started { frame }` and `stopped
{ startFrame, endFrame, frames, dropped }` on its port, allocates nothing per
block on the ring path, and returns `false` once the take is done.

## The file (`src/audio/recording/wavTakeFile.ts`, `takeFileWriter.ts`)

```
0   RIFF|RF64  riffSize  WAVE
12  JUNK|ds64  28 bytes: riffSize64 · dataSize64 · sampleCount64 · tableLength
48  fmt        IEEE float 32-bit, channels, rate
74  fact       frames
86  data       dataSize
94  interleaved float32 LE
```

- **Always valid**: the writer patches the header and flushes the sync handle
  once per second of audio and on finish, so a killed tab leaves a valid WAV
  up to the last flush.
- **RF64**: the JUNK chunk reserves the ds64 chunk (EBU Tech 3306). Past
  4 GiB the header is rewritten as RF64 in place, and its 32-bit sizes read
  `0xFFFFFFFF`. `decodeWav` (`src/audio/media/wav.ts`) reads both.
- **Metadata** `takes/<id>.json` (`TakeMeta`): `state` (`recording` →
  `complete`, or `recovered`), `purpose` (`take` / `sampler` / `calibration`), rate, channels,
  `startFrame`, `frames`, `droppedFrames`, `inputLabel`, `createdAt`. The
  start frame is written as soon as the first frames arrive.

## Recovery

After boot, `RecoveredTakesGate` checks for an OPFS `takes/` folder. Only when
one exists does it load the notice and the recorder. The worker's `scan` lists
takes whose metadata still says `recording`, and finished timeline takes that
never got onto the timeline. It deletes calibrations a closed tab left. A take whose file another tab's
recorder holds open is locked and skipped. The notice offers each one: **SAVE
WAV** recovers it (trims a torn last frame, patches the header for what is on
disk), downloads it and frees the storage a minute later. **DISCARD** deletes
it. A recovered take is not offered again. Measured in Chromium: a tab closed
3.3 s into a take left 3.24 s of audio, recovered to a valid WAV.

## Sampler

REC in the sampler panel opens the stored input with the recording
constraints, records a `purpose: 'sampler'` take, decodes the finished WAV
losslessly (`decodeWav`, at the take's own rate), loads it into the active bank
and deletes the file. The bank no longer stores a decoded webm. The recorder and
the input code load on the first REC.

## Metronome, count-in, tap tempo (`src/audio/metronome/`)

- **The click** sounds on the steps the transport clock posts
  (`src/shared/rt/clock.ts`), at the `audioTime` the notes get. It clicks the
  meter's felt beat (a dotted quarter in 6/8) and accents the bar. It stays
  straight when the song swings: a beat that falls on an odd step (7/16, 5/16)
  is scheduled from the even step before it. Along an arrangement it follows the
  song's [tempo and meter](arrangement.md#tempo-and-meter), and the count-in is in
  those of the bar it leads into.
- **Routing.** Its own gain (CLICK → Level) straight to
  `context.destination`, after the master. Meters, the resampler and STAGE tap
  the master, exports and stems are offline renders, and a take is captured
  from the input, so none of them can contain it. There is no option to print
  it. `metronome.setOutput(node)` is where a cue bus plugs in.
- **Click**: off, when recording (default), always. **Count-in**: none, 1
  (default), 2 or 4 bars, before a PLAY with REC on. Both are kept in this
  browser (`hyphon.metronome`), not in the song.
- **How the count-in starts.** The clock asks `setStartRequester` on every
  PLAY, whoever pressed it, for the first step and the seconds to leave before
  it. MIDI Start goes out when the song starts, not when the count does. In a
  collab room the run carries `leadMs`, and everyone comes in after the count
  of whoever pressed PLAY; somebody who joins a run that is playing gets no
  count. A MIDI clock slave has none either, since the start is not ours.
- **TAP** averages up to eight intervals in whole BPM, by the time of the press
  itself. A tap a third off the average begins a new tempo, a pause a new count.
  On a phone, tap the tempo number in the dock. In a song whose tempo changes it
  sets the tempo event under the playhead.

## Onto the timeline (`src/audio/recording/timeline/`)

In ARR, **R** on an audio track arms it (**+ AUDIO** makes an empty one), and REC
records the input onto it.

- **What REC does.** With a track armed: that track and nothing else. Notes and
  knobs are not recorded, and the button's tooltip says so. With none armed it is
  the note and knob recording it always was. A note recording that is running is
  ended first. One track is armed at a time.
- **Arming** opens the input and keeps it running, so REC has no wait, and every
  take has the same latency (below). Disarming closes it.
- **REC** starts the take, then the song from its start (or the loop) after the
  count-in. Pressed while the song plays, the recording begins on the next bar, or
  with LOOP on, at the start of the next round.
  REC again ends the recording and the song plays on; STOP ends both. The song
  does not start over while a take runs past its last clip. Refused while session
  clips play.
- **Placement.** `PassTracker` notes the context frame of the step the recording
  begins on. The take's first sample has a context frame too. Their difference,
  plus the latency, is the take's `offsetFrames`. Nothing is rounded to a step and
  nothing is cut from the file: what was played ahead of the bar is in it, and a
  slip brings it back.
- **LOOP / PUNCH** (`Arrangement.range`, song v8). Drag on the ruler, or move
  the braces with the arrow keys. LOOP repeats the range in playback too, and a
  recording makes a take of every round; the stub of a round under a beat long is
  dropped, and the last whole round plays. PUNCH begins and ends the recording
  with the range. The song before it is the pre-roll, as many bars as the count-in
  has and at least one.
- **After the stop** the take runs on until its last step has come back through
  the input. The worker hashes it, writes it to the media store
  (`media/<sha256>.f32`) and builds the peaks, in 65,536-frame chunks. The page
  gets the media id, the length and the peaks, never the audio. Then one edit adds
  the media, the track if it is gone, and the takes: one undo step, "record 3
  takes". The take's WAV is deleted.
- **When that fails** (storage full, no signal) the message says so, and the
  finished take is offered as a WAV after a reload.
- **Existing clips.** Over one clip, the passes join its takes and play where they
  were recorded. Over several, they become a clip of their own that wins the
  overlap, like any clip placed there.

PLAY with audio clips in the song, or into a recording, begins about 80 ms later
than it did (`StartRequest.onTime`): a run used to begin in the next block, before
its first step could be scheduled. A note is then a little late; an audio clip
stays in time and would lose its beginning.

## Latency

A take is placed earlier by **output latency + input latency**
(`src/audio/recording/latency.ts`). The Engine HUD (Ctrl/Cmd+Shift+E) shows the sum
and both parts under **Audio input**, after **List inputs**.

- **Output**: `AudioContext.outputLatency`, read when the take ends.
- **Input**, the first of: a value typed into **input offset** or measured by
  **Calibrate**, whichever came last; else an estimate, `baseLatency` + the
  track's reported `latency`. Kept in this browser per input (group and label) and
  sample rate, under `hyphon.inputLatency`. It is never in a song: a placed take
  carries the result.
- **Calibrate** (`calibrate.ts`) needs the output to reach the input: a cable, or
  the microphone held to the speaker or headphone. It plays six 10 ms sweeps,
  records them through the path a take uses, and finds them by cross-correlation.
  Two thirds of them have to agree within 1 ms, or it says that they did not come
  back. The recording is deleted.
- **Arm the track first.** A browser lines its capture buffer up anew for every
  source node. In Chromium, calibrations of an input that was opened anew each
  time were up to 9 ms apart; on one that stayed open they agreed to the sample.
  So an armed input runs on one node (`liveInput.ts`) for the calibration and
  every take, and the HUD says which of the two a measurement was. For takes
  within a millisecond, calibrate after arming; after opening the input again, a
  stored value is good to about 10 ms.
- `outputLatency` wavers. While it is within 3 ms of what it was during the
  measurement, the measured round trip stands. A bigger change is taken for
  another output device, and counts.

## Take lanes and comping

- **Lanes** (`TakeLanes.tsx`) open under a track once one of its clips has two
  takes; ▾ folds them. Lane n shows take n of every clip, lit where the comp plays
  it.

  | Gesture on a take | Does |
  |-------------------|------|
  | swipe | the clip plays this take there (grid; Shift = step) |
  | double-click, Enter | uses all of it |
  | Shift+Enter | uses it in the loop / punch range |
  | ✕, Delete | deletes it; its part of the comp goes to another take, and the last take takes the clip with it |

- **Model** (`src/arrangement/takes.ts`). `AudioClip.takes` are pieces of media,
  each with the step and source frame it is anchored at. `AudioClip.comp` says
  from which step on which take plays. Neither touches audio, so moving, trimming
  and splitting a comped clip works as for any clip, and a slip moves all its
  takes together.
- **What plays is what exports.** `playedClips(arrangement)` turns a comped clip
  into its parts, for the live player, the offline render behind stems and
  exports, and the waveforms. The seams are equal-power crossfades of 5 ms that
  end on the seam. Audio tracks cannot be frozen yet (#1629 P5); a freeze reads
  the same function.
- **Undo** covers recording, comping and deleting takes. Undoing a recording takes
  its clip away and leaves the media in the store, so redo has it.

## In a room (Collab)

A take is a local file, and the room shares the song, not the audio. Everybody
gets the clip, its takes, the comp, and each take's name, rate and length, so the
clip has its place and size everywhere. Where the media is not in the browser's
store, the clip says **audio on another device** and is silent; exports list it as
missing. Two people's takes in one clip are both kept, and of two comps made at
the same moment one wins whole.

## Browsers

The versions are from MDN's compatibility data (8.1.14) for the APIs used.
**Only Chromium has been tested** with a recording; the other columns are what the
APIs promise.

| | Chrome, Edge | Firefox | Safari | iOS (every browser) |
|---|---|---|---|---|
| Recording (OPFS sync handles with synchronous `getSize` / `flush` / `truncate` / `close`) | 108 | 111 | 16.4 | 16.4 |
| Echo cancellation off | yes | yes | yes | yes |
| Noise suppression, auto gain off | yes | yes | constraint ignored | constraint ignored |
| `channelCount` | yes | ignored | ignored | ignored |
| `outputLatency` | 102 | 70 | 18.4 | 18.4 |
| Transport clock | worklet | worklet | main-thread timer | main-thread timer |

- **Firefox** refuses an input at another rate than the engine's: set both to the
  same rate in the system.
- **Safari and iOS** have no constraint for noise suppression and auto gain, so
  the picker shows `?` for them; an interface with its own preamp avoids both.
  Before 18.4 there is no `outputLatency`: without a calibration a take is late by
  the whole output latency, with one the measured value contains it.
- **iOS**: a page in the background stops getting input. A Bluetooth headset adds
  its own latency and, with its microphone in use, plays in call quality; use a
  cable.
- **Without SharedArrayBuffer** (a host without COOP / COEP) everything works: the
  take reaches the worker over a port, the clips reach the worklet as pages.

## API (`src/audio/recording/takeRecorder.ts`)

| Call | Does |
|------|------|
| `recordingSupport()` | `{ ok }` or `{ ok: false, reason }`, without opening anything (`recordingSupport.ts`, entry chunk) |
| `startTake({ context, input, purpose?, atFrame? })` | resolves once the worker holds the file; `started` → first frame; `stop(atFrame?)` → `TakeMeta`; `abort()` deletes |
| `listRecoverableTakes()` / `recoverTake(id)` / `discardTake(id)` | recovery |
| `importTake(id)` | the take as media with peaks, made in the worker |
| `readTakeFile(id)` / `decodeTake(id)` / `toAudioBuffer(decoded)` | read a take (decode only short ones) |

## Tests

- Ring: wrap, mono, drops and their order, int32 counter wrap: `src/shared/rt/__tests__/takeRing.test.ts`.
- File: round trip through `decodeWav`, silence for drops, RF64 promotion, the per-second commit, recovery of a torn file, truncation: `src/audio/recording/__tests__/takeFile.test.ts`.
- Worklet: the real processor class block by block, through the ring and the writer into a decoded file, sample-exact start and stop, late stop, drops, the port path: `src/audio-worklets/__tests__/recorderProcessor.test.ts`.
- Input: constraints, kept processing, stored device, fallback: `src/utils/__tests__/audioInputDevice.test.ts`.
- Sampler REC, the unsupported state, no MediaRecorder: `src/components/sampler-panel/__tests__/useSamplerRecording.test.ts`.

- Placement, passes, latency and the input's failures: `src/audio/recording/timeline/__tests__/`; calibration against a simulated room: `src/audio/recording/__tests__/latency.test.ts`; the import, chunk by chunk, against the store's own encoder: `takeImport.test.ts`.
- Takes, comps, undo and what a peer may send: `src/arrangement/__tests__/takes.test.ts`, `src/collab/__tests__/takesUndo.test.ts`, `remoteShape.test.ts`.
- A comp live against its offline render, bit for bit, and the seam: `src/audio/audioTracks/__tests__/audioClipPlayer.test.ts`.
- Lanes, swipes, keys: `src/components/arrangement/__tests__/TakeLanes.test.tsx`, `RangeBar.test.tsx`.
- **In the browser**: `tests/timeline-recording.spec.ts` (Chromium), with an input
  that hears the page's own output 37.4 ms late. It calibrates in the HUD and
  records 8 bars of clicks, which have to be within ±1 ms of the grid (measured:
  on the frame). Then it records three rounds of a loop, comps them by swiping,
  undoes and redoes, and compares the live voice with the exported stem (measured:
  the rounding of a 24-bit file).

The browser path of #1498 was checked by hand in Chromium with
`--use-fake-device-for-media-stream`: SAB and port paths, exact start and stop
frames, the heap figure, and kill and recover.

## Not built yet

- Monitoring the input through the mix. Listen to the interface's direct output.
- Several inputs at once, and more than one armed track.
- A cue bus for the click (`metronome.setOutput` is its place).
- Warping takes (#1629 P4) and sending audio to the others in a room.
- Clearing media no song uses any more (#1629 P5): deleted takes stay in the store.
