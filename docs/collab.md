# Collaboration: the project as a CRDT document

Epic [#1597](https://github.com/ford442/web_sequencer/issues/1597). The project becomes one
[Yjs](https://github.com/yjs/yjs) document that every editor applies the same operations to: this
tab, another tab, later a remote peer or the co-producer agent. Per-editor undo (P2), presence and
WebRTC (P3), the agent as a peer (P4) and a relay with transport sync (P5) all build on it.

**Status: P3 — people on different machines can work on one song.** With `?collab=webrtc`, **SHARE**
makes a link; whoever opens it edits (or only watches) the song live, over encrypted WebRTC
connections, and PLAY starts everybody on one bar. P2 made the document the source of truth: every
song store is bound to it, undo goes through it (one `Y.UndoManager` per local editor), and two tabs
on `?collab=local` edit one song.
P1 laid the document, codec, update log and local provider. The audio thread,
`src/shared/rt/**`, `src/audio/controlPlane/**` and the worklets are untouched.

| Module | Role |
|--------|------|
| `src/collab/doc.ts` | Doc shape: one root `Y.Map` per subsystem, the field → subsystem table, origins |
| `src/collab/yjson.ts` | JSON ↔ Yjs: create, read, and reconcile a snapshot in place as minimal operations |
| `src/collab/codec.ts` | `SavedSongData` ↔ doc (`writeSongToDoc`, `readSongFromDoc`), the song's shape rules |
| `src/collab/updateLog.ts` | The `doc.ylog` byte format (no Yjs import) |
| `src/collab/projectDocCodec.ts` | ProjectStore's session-less save path, loaded on demand |
| `src/collab/session.ts` | `openCollabSession`: live doc + log persistence + provider |
| `src/collab/providers/` | The provider interface, the `local` (BroadcastChannel) and `webrtc` providers, the presence format |
| `src/collab/providers/webrtc/` | What `webrtc.ts` is made of: room keys, frames, one peer's link, limits, the update guard, `RTCPeerConnection`s, the signalling client |
| `src/collab/remoteShape.ts` | Whether a song field from another machine has a shape the app can take |
| `src/collab/room/` | A room as the person sees it: panel, controller, links, where to meet (`roomConfig.ts`), the shared transport (`roomRun.ts`, `roomTransport.ts`) |
| `src/collab/peerCursors.ts` | Presence on the page: sends what this person is on (step, knob, clip, Song Mode cell), outlines what the others are on (Yjs-free) |
| `src/collab/collabQuery.ts`, `CollabBridge.tsx` | The `?collab=local` / `?collab=webrtc` flag; the lazy bridge that starts the runtime (every page load) and, with the flag, adopts the session's doc or shows the room panel |
| `tools/collab-signal/` | The signalling relay, a server of its own |
| `src/collab/binding.ts`, `appBindings.ts` | How a store joins the doc (Yjs-free), and the app's bindings |
| `src/collab/fields.ts` | One top-level song field in and out of the doc; which fields a transaction changed |
| `src/collab/runtime.ts` | `ProjectRuntime`: stores ↔ doc, edit scopes (human, agent, load, playback), gestures |
| `src/collab/history.ts`, `editLabels.ts` | Per-editor `Y.UndoManager`s, labelled steps, jump-to |
| `src/collab/liveProject.ts`, `liveProjectRuntime.ts` | The app's Yjs-free handle on the runtime, and the lazy chunk that creates it |

## Trying it

**Between machines** (or two browser profiles on one): start the relay and the app,

```bash
pnpm run collab:signal
```

```bash
pnpm run dev:fast
```

open the app with `?collab=webrtc`, press **SHARE** in the header, and open the link in the other
browser. A page on another machine needs HTTPS (WebCrypto and AudioWorklet do) and a relay that both
can reach; how to run one is in [tools/collab-signal](../tools/collab-signal/README.md).

| Setting | When the app is built | For one browser (localStorage) | Default |
|---------|-----------------------|--------------------------------|---------|
| The relay | `VITE_COLLAB_SIGNAL_URL` | `hyphon:collab:signal-url` | `ws://localhost:8787` in dev; none in a production build, where SHARE says so and is off |
| STUN / TURN | `VITE_COLLAB_ICE_SERVERS` (JSON, as in `RTCConfiguration.iceServers`) | `hyphon:collab:ice-servers` | two public STUN servers, no TURN |

There is no query parameter for them: a link must not choose the server its reader connects to.

**Between tabs:** open the app with `?collab=local` in two tabs. Each tab opens a session on the autosave project,
joins the BroadcastChannel room `project:autosave`, and shows the room's song: paint a step, turn a
knob or move a clip in one tab and the other follows. Ctrl/Cmd+Z in a tab undoes that tab's own
edits only. Point at a step (hover, or keyboard focus) in one tab and the other outlines that step in
a colour of its own for that tab. In the console:

```js
__HYPHON_COLLAB__.peers()     // doc client ids of the other tabs
__HYPHON_COLLAB__.presence()  // the other tabs' grid cursors, by client id
__HYPHON_COLLAB__.readSong()  // the song the document holds
__HYPHON_COLLAB__.history()   // this tab's undo steps (human and co-producer), oldest first
```

Without the flag the runtime still binds the stores to a private, in-memory doc (undo and the
history panel work the same), but no session, log or provider is opened. Yjs stays out of the entry
chunk either way: it is in the lazy `CollabBridge` chunk, and `ProjectStore` imports only the
Yjs-free `updateLog.ts`.

## The document

| Root map | Song fields (`SONG_FIELD_SUBSYSTEM`) |
|----------|--------------------------------------|
| `patterns` | `pattern`, `trackStorage`, `activeTrackSlots`, `trackParamStorage` |
| `tracks` | `params`, `noteFx` |
| `mixer` | `tempo`, `swing`, `stepCount`, `timeSignature`, `trackLengths`, `ambianceUrl` (what `transportMixStore` owns), `audioTracks` (`audioTrackStore`, #1629), `mixer` (`mixerStore`, one map per channel: [audio-engine/mixer.md](audio-engine/mixer.md)) |
| `arrangement` | `arrangement`, `songStructure` |
| `session` | `session` |
| `automation` | `automationLanes`, `modulation`, `rbsTrakEvents` |
| `patchBay` | `audioGraph`, `pcfFilter` |
| `wam2Slots` | `wam2` |
| `lyrics` | `ttsPhrases` — a slot array of `Y.Text`, so two people can type one phrase |
| `meta` | `version`, `midiMappings`, `rbsLoopStart`, `rbsLoopEnd` |
| `assets` | `embeddedSamples`, `backgroundImage` (opaque strings; see Persistence), `media` (refs into the media store by hash, bound with `audioTracks`) |
| `extra` | any top-level field the table does not know yet |
| `doc` | bookkeeping: `version` (`PROJECT_DOC_VERSION`), `keyOrder` |

The table is typed over `keyof SavedSongData`, so a new song field does not compile until it has a
home. Within a subsystem a field is stored under its own name, so each map reads like a slice of the
song JSON.

### Representation (`yjson.ts`)

| JSON | Stored as | Why |
|------|-----------|-----|
| object | `Y.Map` | each key merges on its own: two knob moves on one synth both land |
| array, rule `slots` | `Y.Map` of index → value + a length register | fixed slots (the 32 steps). Two edits to one step are one register and converge on one value; a `Y.Array` would end with both inserted (33 steps). A parameter's locks (`locks.*.values`) are slots too, so two people locking one knob on different steps keep both |
| array, rule `list` | `Y.Array` | ordered collections (clips, lanes, points, scenes). Elements with a unique `id` / `slotId` are matched by it |
| array of primitives | one atom | time signature, chord notes |
| string, rule `text` | `Y.Text` | lyrics; patched by a prefix/suffix diff |
| anything with rule `atom` | one opaque value | preserved import data (`rbsTrakEvents`) |

The rules (`SONG_SHAPE_RULES` in `codec.ts`) are consulted only when content is created. Reading is
self-describing, so a build with different rules still reads the document. Keys that start with
`\u0001` are reserved for the representation; data keys that do are escaped. Inside an atom, so is
`__proto__`: Yjs decodes an atom object with `obj[key] = value`, so a raw `__proto__` key swapped the
received object's prototype and was lost on every other peer. Atoms without such keys are stored
exactly as before, and an atom key that is not an escape reads as itself.

Reconciling a snapshot (`writeSongToDoc`) changes only what differs: writing the song the document
holds emits no update, and one step edit is one small update. List reconciliation keeps an
element's Yjs identity by id. Yjs 13 has no move, so a reordered element is deleted and
re-inserted; the elements kept in place are the largest set already in order, preferring unchanged
ones, so dragging one clip past others re-inserts only that clip.

### The codec contract

For every song `s`, `JSON.stringify(readSongFromDoc(songToDoc(s))) === JSON.stringify(s)`, byte for
byte, also after the binary encoding. Key order is part of that: Yjs keeps a map's insertion order
through encoding, and the top-level order is in `doc.keyOrder`. `src/collab/__tests__/codec.test.ts`
holds every file in `test-fixtures/` (AI songs, their recorded imports, the RBS corpus, the MIDI file)
and a song that sets every field to it, reconciles each fixture into every other one, checks that
`exportAISong` is unchanged, and runs fast-check over arbitrary JSON. `yjson.test.ts` forks two peers
and checks that concurrent edits converge: one value per step, both of two new clips, both edits of
one lyric line, a reorder that never moves one clip's edit onto another.

Origins: `DOC_ORIGINS.save` (a project save), `.log` (frames read back from disk), `.seed` (a doc
created from project.json or from the stores), `.load` (a song load or import), `.playback` (state
the transport writes while it plays). Remote updates carry the provider as origin. Undo tracks only
the two editor origins (`EditorOrigin('human')`, `EditorOrigin('agent')`), so none of these is ever
undone.

## Persistence: ProjectStore v2

`PROJECT_STORE_VERSION` is 2. A project directory may now hold `doc.ylog` beside `project.json`:

```
"HYDL"  u8 format version (1)  { u32le byteLength, byteLength bytes of Yjs update }*
```

- **When a project gets a log**: the first time it is opened in a collab session. The session seeds
  the doc from project.json and writes the log. A project that never had a session has no log, and
  its saves never load Yjs. A v1 project loads as before and re-saves as v2.
- **Saves keep the log in step.** With a session open, `saveProject` writes the song into the live
  doc (`attachLiveDoc`) and the session appends the update. In a `?collab=local` tab the stores
  have already written their fields (`storeFields`), so a save writes only the rest: its snapshot
  is older than the doc, and would otherwise revert edits made while it was being saved. With no session but a log on disk,
  `saveProject` loads `projectDocCodec.ts`, rebuilds the doc from the log, writes the song and
  appends the diff. A store continues one client id for its session-less edits while the log holds
  them, so the state vector grows per page load, not per save.
- **project.json stays the readable snapshot** and is what `loadProject` and crash recovery read. It
  is written from the document: a save reads the bound fields back through the codec
  (`useSongStorage/save.ts`). In a session, the app loads from the document.
- **Blobs stay out of the doc.** Sample banks and the background image remain content-addressed
  files; the doc holds the song without them (`loadProjectSnapshot`). The codec still carries them
  (the `assets` map) so it is lossless on its own. Audio clips' media is referenced by hash
  (`media`, #1629; see [audio-tracks.md](audio-tracks.md)): the doc holds the reference, the media
  store the audio.
- **Locking.** Log writes are read-modify-write under a per-project lock: a Web Lock
  (`hyphon-project:<id>`) across tabs where the browser has them, and a promise chain within a page.
- **Compaction.** A session rewrites the log as one frame holding the whole merged doc once peers
  have answered and every 64 appends; the session-less path does the same past 64 frames. Each tab
  appends only its own edits, and compaction writes everything the tab has seen.
- **Crashes.** A torn last frame is dropped on read. A failed append keeps the edits queued for the
  next flush, and the save reports `Project doc log: …`.

## Stores ↔ document (P2)

The document is the source of truth; the stores (`patternStore`, `instrumentStore`,
`samplerBanksStore`, `transportMixStore`, `arrangementStore`, `sessionDocumentStore`,
`automationStore`, `noteFxStore`, the patch bay's controller) are its synchronous, typed views. They
stay because the audio path reads their refs on every step, and because they are what React
subscribes to (`useAppStateSelector` call sites did not change). `ProjectRuntime` keeps the two in
step:

- **store → doc.** Each binding (`appBindings.ts`) names its song fields. When a store changes, the
  runtime writes the fields whose value changed (by identity: stores update immutably) as a minimal
  transaction (`fields.ts` → `reconcileEntry`) under the current editor's origin. One painted step
  is one step's worth of update.
- **doc → store.** A transaction the runtime did not write from a store (a peer, an undo or redo, a
  load) is read back into the stores of the fields it changed, keeping every unchanged subtree by
  identity (`preserveIdentity`) so memoised UI does not re-render. Writes caused by that projection
  are not echoed back.
- **Stores must be synchronous** (`useSyncExternalStore`, `valueStore.ts`): a write lands in the doc
  inside the scope that made it. That is why the pattern, the instrument patches, the arrangement
  and the session document moved out of `useState`.
- **Not bound:** audio (sample banks), the background image, WAM2 plugin state, MIDI mappings and the
  .rbs extras. Saves read them from their owners; they are not undoable.

Measured in node: ~0.65 ms per painted step (pattern and track storage), ~0.17 ms per knob move,
~0.19 ms per undo. `knobDragRenderBudget.test.tsx` holds a knob drag during playback, with the doc
attached, to the render count it had before (90 commits, 30 rack renders per 30 moves), and
`appRenderBudget.test.tsx` still allows one grid render per pattern edit and nothing else.

### Edit scopes

| Scope | Origin | Undo |
|-------|--------|------|
| `human` (default) | `EditorOrigin('human')` | Ctrl/Cmd+Z, Shift+Z, Ctrl+Y, the panels' buttons |
| `agent` — `liveProject.edit('agent', fn, label)` | `EditorOrigin('agent')` | the co-producer's `undo()`, or the history panel |
| `load` — song load, import, crash restore | `DOC_ORIGINS.load` | none; clears both histories (inside an agent step it is that step) |
| `playback` — RBS per-slot knob recall | `DOC_ORIGINS.playback` | none |

Each co-producer tool call is one `agent` edit: one transaction, one step labelled with the tool call
(`Co-producer: edit_pattern closedHat slot 0`). Yjs never lets an undo manager overwrite a key a
different origin changed since, so the human's undo leaves the co-producer's edits alone, a tab's
undo leaves another tab's alone, and the other way round.

### Steps and labels

A pointer down or key press begins a gesture. Its first edit starts a new step unless it is the
same kind of edit as the step being captured (painting more cells, turning the same knob), the way
typing joins one step in a text editor; 500 ms without an edit (`captureTimeout`) also ends a step,
except while the pointer is still down: a slow drag is one step however long its writes are apart.
So eight quick clicks on the grid are one step, "paint 8 steps (Open hat)", and a knob drag right
after them is the next, "Synth A: Cutoff 2500 → 4900". Labels come from the step's fields before its
first and after its last write (`editLabels.ts`), unless the edit gave one.

The history panel (HIST in the bottom bar) lists both editors' steps oldest first. Clicking a step
puts the song back to right after it, by undoing or redoing that step's own editor only.

## The `local` provider

BroadcastChannel room `hyphon-collab:<room>`, structured-clone messages with `v: 1`:

| Message | Meaning |
|---------|---------|
| `hello { from, sv }` | joining: my state vector |
| `state { from, to, update, sv }` | reply: what `to` is missing, plus my state vector so it can send back what I lack (`sv: null` ends the exchange) |
| `update { from, update }` | a local edit, as it happens |
| `bye { from }` | leaving |
| `presence { from, state }` | what this tab shows the others: `{ cursor: { row, step } \| null }`, or `null` |

`presence` is ephemeral: it never enters the doc, the log or undo. A tab sends it when it changes,
again to each peer it has not seen before, and every 10 s while set; a peer it has not heard from for
30 s (a tab closed without `bye`) is dropped. A build without presence ignores the message, so the
protocol version stays 1. Received state is copied field by field: a row key of 1–64 characters and a
step of 0–4095, nothing else.

Messages from another protocol version, or that do not parse, are ignored; an update that does not
apply is dropped with a warning. `whenSynced(timeoutMs)` resolves true once a peer has answered, or
false when the tab is alone. The provider interface (`providers/types.ts`) is what the `webrtc` and
`relay` providers implement next.

## The `webrtc` provider

A room is a full mesh: every browser has one ordered, reliable data channel to every other, and sends
its own edits to each. Nobody passes on anybody else's. The relay is only used to connect.

| Part | Does |
|------|------|
| `signalling.ts` | Joins the relay under the room id, and seals SDP and ICE with the room's `signal` key. Joins again by itself (with a growing delay) when the relay goes away; people who are connected stay connected |
| `rtcConnector.ts` | One `RTCPeerConnection` per person. The newcomer offers. Retries a connection that fails, or a call nobody answers |
| `peerLink.ts` | The [handshake](#the-handshake-on-a-data-channel), then sealed messages both ways within the limits; measures the clock offset |
| `wire.ts` | Messages in frames of at most 16 KiB |
| `updateGuard.ts` | The quarantine copy |

Messages, after `AUTH`:

| Message | Meaning |
|---------|---------|
| `syncRequest` | my state vector; send me what I lack. Asked of every editor on connecting, now and then after that, and when an update arrives that builds on something we do not have |
| `state` | the answer to it, and accepted only as one |
| `update` | my edits of the last few milliseconds, merged |
| `presence` | what I show the others |
| `ping` / `pong` | the clock offset: eight quick ones, then one every 5 s; the sample with the shortest round trip wins |
| `bye` | leaving |

**Two roles.** An *editor* has the signing key. A *viewer* has a document that is read-only here (an
edit is put back, with a word about why) and whose updates every honest peer refuses, so a modified
app gains nothing.

**Your own song.** The person who shares keeps their project: the room edits their song, and it is
autosaved as before. Whoever joins gets the room's song beside their own, which stays where it was and
comes back on **LEAVE**. The room's song is saved under `room-<room id>`, so a reload goes on with it.
Reloading rejoins the room; opening a link never connects before **JOIN**.

## Presence: who is on what

`CollabProvider` carries presence beside the doc: `setPresence(state | null)`, `presence()` (the other
peers' state by doc client id) and the same `subscribe`.

| Field | Holds |
|-------|-------|
| `cursor` | the step under the pointer or keyboard focus: `{ row, step }`, or null |
| `control` | what it is when it is not a step: `knob:<module>/<label>`, `clip:<id>` (arrangement) or `cell:<row>:<measure>` (Song Mode) |
| `name` | the name typed in the room panel, at most 32 characters |

`peerCursors.ts` reads this tab's from the page and outlines each peer's with `data-peer-cursor` and
`--peer-color`, the way the playhead marks the current step, so no component re-renders when a peer
moves. The panel lists who is in the room in the same colours (eight, never two alike in one room).

What a peer points at in a view that is not open here shows nothing until it is. Two sliders with the
same name in one module cannot be told apart, so neither is marked.

## Playing together

PLAY and STOP in one browser are PLAY and STOP in all of them, unless somebody unticks *Play and stop
together*. A viewer follows the room; their own PLAY and STOP are only theirs.

The doc's `transport` map holds one value, `run`: whether it plays, the tempo, swing and bar length,
and which step was heard at what time on whose clock (`roomRun.ts`). It is not song data: never
undone, and in no saved song. Whoever presses PLAY writes a run that starts 400 ms later, so that the others hear of
it in time. Everybody else, and anybody who joins later, comes in on the next bar they can still make.

To land on the same moment, a browser needs three things:

1. **The writer's clock.** `ping`/`pong` give the offset between the two `performance.now()`s, with an
   error of at most half the shortest round trip.
2. **When its own sound is heard.** `AudioContext.getOutputTimestamp()` ties the audio clock to
   `performance.now()` at the output, so the device's latency is accounted for (`outputClock.ts`).
   In the first moments of an `AudioContext` that relation jumps by up to tens of milliseconds, so
   a browser follows the room only once its audio has run for 1.2 s (`outputSettled`).
3. **An exact start.** The clock worklet is told the audio time of its first step (`ClockStart`), and
   is corrected (`nudge`) if the output skips before that step is heard.

Measured with two browser processes on one machine: 0 to 4 ms apart, also for somebody who joins later.

`tests/collab-webrtc.spec.ts` holds two such processes to 10 ms on the first step both play, wherever
that step could have been in time. It runs them on Chromium's clock-driven output
(`--disable-audio-output`): with the PulseAudio null sink of a Linux runner the output itself moved,
by 19 to 207 ms on CI, and the bound was never applied. A busy machine's output moves against its own clock, and a start
planned before it moved is late by as much, whatever the room does. So the test notes, from the
browser's `getOutputTimestamp()`, where each output stood when the start was planned and at every
step since (`tests/helpers/roomClock.ts`):

- **Both outputs within 3 ms of the plan** for the first three steps (for a browser already playing:
  still since five steps before): the first step is within 10 ms, or the test fails.
- **Either moved:** the room has to bring them within 10 ms, for five steps, while neither output
  moves. It fails when both held still for 72 steps (long enough to close 100 ms in 15 ms nudges)
  and the two are still apart.
- **Neither happened in 30 s:** the test ends as *skipped*, with the reason, not as passed, and
  prints how many measurements had no answer.

It also puts one browser's clock 40 ms late on purpose and requires the other rule: the room brings
it back.

After the start each browser runs on its own audio clock, and holds it to the run. No two clocks run
exactly alike (20 parts per million is 12 ms in ten minutes), and an output that skips a buffer is late
from then on. When five steps in a row agree on an error of more than 3 ms, the steps still to come move
by at most 15 ms at a time; more than 100 ms off, the browser comes in again on the next bar. On a
machine so busy that the audio itself drops out, browsers are tens of milliseconds apart or more until
it recovers. Tempo changes reach everybody through the song. In a song with a
[tempo map](arrangement.md#tempo-and-meter) the run says which song step it began on, and each browser works out the later
steps from its own copy of the map. When the person whose clock the run is on leaves, somebody who is playing
writes it again on theirs. A browser that follows an external MIDI clock does not follow the room.
Song Mode on or off is each person's own.

## What a room does not carry

Sampler audio, recorded or imported audio clips and the background image stay on the machine they are
on: the steps and clips arrive, silent, and the panel says so before sharing. Nobody can be thrown out
of a room; make a new one. The saved songs of old rooms (`room-…`) are not cleaned up yet.

## Threat model: rooms between machines

This section was written before the `webrtc` provider and is what its code is checked against. The
transport decision is [ADR 0002](adr/0002-collab-transport.md).

### What is protected, and from whom

| Asset | Must hold |
|-------|-----------|
| The song | Only people with the room link can read it. Only people with the **editor** link can change it. |
| The app | Nothing a peer sends can crash it, hang it, or corrupt the document it holds. |
| The person's own project | Joining a room never overwrites the song they had, and never sends it to the room. |
| Undo | A peer cannot add to, or remove from, this tab's undo history. |

| Who | Can do | Trust |
|-----|--------|-------|
| **Signalling server** (and anyone on the path to it) | Drop, delay, reorder, replay and misroute messages; see IP addresses, the room id, timing and sizes | None. It must never see song content, names, SDP or ICE in clear |
| **STUN / TURN server** | See the address of whoever joins; TURN also carries encrypted packets | None |
| **Someone without the link** who knows or guesses a room id | Connect to the signalling server and join that room id | None. Must get no further than a failed handshake |
| **Viewer** (has the view-only link) | Read the song and see everyone's presence; send anything at all | Must not be able to change the song |
| **Editor** (has the editor link) | Change the whole song, like anyone at the keyboard | Trusted with the song, **not** with the app: bad data is still refused |

Out of scope: a compromised browser or extension, somebody reading the screen, traffic analysis, and
taking back access from one person (make a new room instead).

### Who can join: the room secret

Sharing a song makes three random values in the browser: a 32-byte **view secret**, and an Ed25519
signing key and its public key. They travel only in the link's fragment, which browsers do not send
to servers or put in `Referer`:

```
…/?collab=webrtc#room=e.<view secret ‖ public key ‖ signing key>     editor link
…/?collab=webrtc#room=v.<view secret ‖ public key>                   view-only link
```

Everything else is HKDF-SHA-256 of the view secret, with the public key as salt and one label per
use (so a link with a swapped public key is simply a different room):

| Label | Gives | Seen by |
|-------|-------|---------|
| `room-id` | 128-bit room id | the signalling server |
| `signal` | AES-256-GCM key for SDP and ICE | room members |
| `hello` | AES-256-GCM key for the first message on a data channel | room members |
| `session` | the input for each connection's own keys | room members |

The view-only link cannot be turned into the editor link: the signing key is not derived from
anything a viewer has.

**The link is the key.** Whoever gets it is in: it stays in the browser history and in whatever chat
it was pasted into. There is no list of accounts to check against. The panel says so where the link
is copied.

### The handshake on a data channel

DTLS already encrypts the channel. The handshake adds what DTLS does not know: that the other end
has the room secret, that it is the end we negotiated with, and whether it may edit.

1. Each side sends `HELLO` (random 32-byte nonce, doc client id, role) sealed with the `hello` key:
   the offerer as soon as its channel is open, the answerer once it has the offerer's. Chromium can
   drop a message that reaches an offerer whose channel has not reported open yet, and a dropped
   `HELLO` made the next frame look like a wrong secret, which blocks the peer.
2. Both compute a transcript hash over the room id, both DTLS certificate fingerprints, and both
   HELLOs. HKDF of the `session` secret with that hash as salt gives one AES-256-GCM key per
   direction.
3. Every later frame is sealed with that key and a counter as IV. A frame that is replayed,
   reordered, dropped or altered does not decrypt, and the connection ends.
4. The first sealed frame is `AUTH`: an editor signs the transcript with the room's signing key. No
   valid signature means viewer, whatever HELLO claimed.

The signature covers both certificates, so a viewer sitting between two editors cannot pass one's
signature to the other.

### What a malicious peer can send, and what happens

A **violation** closes the connection, blocks that peer for as long as this tab is in the room, and
shows the reason in the panel. Honest senders pace themselves below the same limits, so they never
hit them.

| Attack | Defence | Limit |
|--------|---------|-------|
| Join without the secret | HELLO does not decrypt → closed | 15 s to finish the handshake |
| Oversized message | Refused at the first fragment, before anything is buffered | frame 16 KiB; message 8 MiB |
| Flood of messages or bytes | Token bucket per peer, counted before decryption | 200 frames/s (burst 2,000); 1 MiB/s (burst 24 MiB) |
| Presence spam | Own bucket; the UI redraws at most once a frame | 30/s (burst 60); 1 KiB each |
| Oversized or malformed presence | Fixed fields, checked one by one, unknown ones dropped (the `local.ts` bounds) | row 64, control 128, name 32 characters; step 0–4095 |
| Presence in someone else's name | A peer has one presence, tied to its connection | — |
| Asking for the whole song again and again (each answer costs us the upload) | Own bucket | 1 every 5 s (burst 4) |
| A full state nobody asked for | Refused: a state is only accepted as the answer to an open request | — |
| Bytes that are not a Yjs update | `Y.decodeUpdate` throws → violation | — |
| An update that decodes but breaks Yjs when applied | Applied to a **quarantine copy** of the document first. If that throws, the copy is thrown away and the real document never sees the update | — |
| A valid update made to be slow to merge (Yjs resolves conflicts in quadratic time: 96 KB can take 8 s) | The quarantine copy has a deadline, and each peer a budget of merge time | 1.5 s per update; 100 ms/s (burst 4 s) |
| Edits under *our* Yjs client id | Refused when they go past what we have written ourselves | — |
| An edit that builds on edits we do not have (Yjs would keep it waiting inside the document) | Not applied. We ask that peer for its whole state instead, which has both if it is honest | One request at a time, 1 every 6 s (burst 3) |
| Growing the document without end | Capped | 32 MiB document |
| An edit from a viewer | Role is per connection, proven by signature → violation | — |
| Well-formed edits with the wrong shapes (`tempo: "x"`, a pattern that is a string) | Each field is checked before it reaches a store; one that does not fit is not shown, and the document keeps it until someone edits that field | tempo 30–300, meter and step count as the app allows |
| Reading slowly, so our send queue grows | Connection closed | 16 MiB queued |
| Joining many times | New connections have a bucket, and there is a room size | 8 people; 1 connection every 6 s (burst 16) |
| Lying about its clock, to start us at a silly time | A start further away than 5 s, or in the past, is moved to the next bar from now | ± 5 s |

Why the quarantine copy: of 200,000 randomly damaged updates, about 34,000 still passed
`Y.decodeUpdate`, 480 of those threw in the middle of `Y.applyUpdate`, and 4 left the document
unusable afterwards. With the copy in front, 176,000 more did neither to the real document. The copy costs about what the
update itself costs (0.4 ms for an edit, 19 ms for a whole 236 KB song).

Why nothing may wait in the document: the copy alone was not enough. Of 17,753 damaged updates that
it let through, 27 left a document that worked in this tab and threw when it was loaded again, so a
saved project would not have opened. Every one of them had edits waiting for others. Without those,
0 of 42,900 did (`webrtcFuzz.test.ts`).

What an **editor** can still do, by design: delete or replace the song, fill it with 32 MiB of
valid nonsense, and write edits that carry another person's Yjs client id (Yjs edits are not signed
one by one; "who did this" is a hint, not proof). They can also make two people's copies differ, by
sending each a different edit under one id or an edit in an impossible place. The answers are undo,
the copy each person had before joining, and a new room.

### What the signalling server can see and do

It sees sockets (so IP addresses), the room id, which socket sends how many bytes to which, and
when. It does not see the view secret, the document, names, SDP or ICE candidates: `data` is
AES-GCM ciphertext bound to the room and to the sending and receiving peer ids, so a message moved
to another room or receiver does not open.

It can refuse service, and it can put its own socket in a room; that socket fails the handshake. It
forwards only to the one socket a message names, never broadcasts content, never logs a payload, a
room id or an address, and has its own limits (below) so that one client cannot use it as a general
relay or exhaust its memory.

### Your IP address

A direct connection shows your IP address to the other people in the room, and joining shows it to
the signalling and STUN servers. That cannot be avoided without a TURN server. The panel says this
**before** anything connects: opening a room link does nothing on the network until **Join** is
pressed.

## Next

- **P2** — done: store bridges, `Y.UndoManager` per editor origin, history panel, `useUndoRedo.ts`
  retired, the doc authoritative (see above). Acceptance: `tests/collab-undo.spec.ts`.
- **P3** — done: the `webrtc` provider, the relay, rooms, presence on steps, knobs and the song view,
  and the threat model. Acceptance: `tests/collab-webrtc.spec.ts`, `webrtcFuzz.test.ts`,
  `signalServer.test.ts`.
- **P4** — the co-producer as a peer (`CollabHost`, `agent:<id>` origins, agent notes).
- **P5** — started: bar-aligned transport and the viewer role (above). Open: a relay that keeps the
  document, so that a room outlives the people in it, and samples in rooms.
