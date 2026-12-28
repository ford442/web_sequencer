# Mixer: channel strips

Every track has a strip (#1796): input → 4-band EQ → fader → pan, with post-fader
sends to the song's reverb and delay. The strips are driven by the
song (edited in the MIX view), by automation lanes and by collaborators.

| Where | What |
|-------|------|
| `src/audio/mixer/model.ts` | Channels (`MIX_TRACK_KEYS`), ranges, the neutral strip, normalising |
| `src/stores/mixerStore.ts` | The song's `mixer` map. `trackMuteSoloStore` is a view of its mute and solo |
| `src/audio/graph/channelStrips.ts` | The strips as patch nodes: where they sit, upgrading older patches, taking a neutral one out |
| `src/audio/mixer/ChannelStrip.ts`, `eq4.ts` | One strip in Web Audio, live and offline |
| `src/audio/mixer/MixerHost.ts` | Plays the store on the running patch |
| `src/audio/mixer/renderStrip.ts` | Applies the strips in stems, the WAV master and the AI preview |
| `src/audio/mixer/mixParams.ts` | The `mix*` automation lanes |
| `src/components/mixer/` | The MIX view |

## A strip that does nothing is not there

A strip is *neutral* at 0 dB, centre pan, a flat EQ and no sends. Neutral strips
are nodes of the patch, but the compiler splices them out: no `AudioNode` is made
and the cables run as they did before there was a mixer. So a song that never
touched the mixer plays the same samples as before.

The first edit or lane of a channel brings its strip in (`PatchController.engageStrip`)
on the running graph. A strip edited back to neutral (by hand or by undo) is taken out
again half a second later (`disengageStrip`), once its values have settled. One that
only a lane brought in stays until the engine is rebuilt. Within a strip the
EQ and each send are built only once they are used. Mute and solo act on the notes
and never need a strip.

An offline render works the same way: a neutral track's buffer is passed on as it is.

## Where the strips sit

| Channel | On the cable |
|---------|--------------|
| `partA`, `partB`, `bass2` | track buses (303 voices included) → master FX input |
| `kick`, `snare`, `closedHat`, `openHat` | their own output of the drum kit → master dry input |
| `sampler` | sampler bus → master FX input, and the sustain voice → dry input; one-shots enter the strip directly |
| `audio1`…`audio8` | audio track strip → dry input. Fader and pan stay in `audioTracks[]`; the strip adds EQ and sends |

They are ordinary `fixed` nodes, so a WAM insert or any cable can go before or
after one. A patch saved without strips gets them on load (`withChannelStrips`).
A cable the user has rerouted gets a strip of its own on the new route.

The drum kit still renders one sum. `setSoundOutput` takes a sound out of the sum
and onto its own worklet output when its strip comes in ([drumkit.md](drumkit.md)).

## MIX view

MIX in the toolbar opens one strip per channel: mute, solo, fader, pan, sends, and the
EQ behind its own toggle. It is a lazy chunk and opening it engages nothing.

- Controls write `setMixerStrip`; the fader and pan of `audio1`…`audio8` write
  `audioTracks[]`. Mute and solo are `trackMuteSoloStore`, so one solo mask covers
  pattern and audio tracks. Strips of empty audio tracks are disabled.
- While a lane holds a setting, its control shows the lane's value and edits the lane.
- Every control is a named slider. Enter or a double click returns it to neutral.
- Meters use only the analysers that exist: SYNTH A, SYNTH B and SAMPLER have a level
  bar (before the strip). Every sequencer channel has a lamp for its notes. Audio
  tracks have no analyser and so no meter. They are painted from one animation frame.

Not there yet: automation lanes for audio tracks. That is the follow-up; they need a
lane target first.

## Sends

Post-fader, into the patch's own reverb and delay nodes. The reverb is the one the
song's reverb switch selects, and a send follows the switch. If a cable leads from
that reverb or delay back into the strip, the send is cut for as long as the loop
would exist.

Stems carry fader, pan and EQ. The send returns are in the master stem only,
because reverb and delay belong to the master chain.

## Automation

Targets `synthA`, `synthB`, `bass2`, `kick`, `snare`, `closedHat`, `openHat` and
`sampler` take `mixGain`, `mixPan`, `mixReverbSend`, `mixDelaySend` and
`mix{Low,LowMid,HighMid,High}{Freq,Gain}` plus `mix{LowMid,HighMid}Q`. Values are
0–1 like every lane: linear over the setting's range, logarithmic for frequencies.
A lane owns its setting until the transport stops, then the song's own value returns.
Audio tracks have no lane target yet.

## Saving and collaboration

Song schema v7 adds `mixer`, one entry per channel. A v6 song loads with the neutral
mixer. Mute and solo are saved now; before v7 they were lost on reload. In a project
each channel is a map of its own ([../collab.md](../collab.md)): two people can work on
different channels or settings, and undo steps name the setting.

## Tests

- `tests/mixer-parity.spec.ts` compares samples in Chromium: neutral against no mixer
  (exact), edited and undone against no mixer (exact once the reverb tail is over), live against export (within rounding), kick and hats apart.
- `MixView.test.tsx` checks the controls: edits, lanes, undo, names.
- `mixerHost.test.ts` checks the wiring: what comes in when, sends, loops, patch edits.
- `drumkit_offline_test.cpp` and `voiceTiming.realWasm.test.ts` check the split outputs.
