# TTS sampler levels

Supertonic vocal banks used to sit 10-15 dB behind the 303 voices and drums.
This note records the measurement, the two causes, and the fix.

## Measurement

Raw vocoder output, Supertonic ONNX models on CPU, 5 diffusion steps,
speed 1.0. "Voiced RMS" skips 50 ms windows more than 40 dB under the peak
(silence padding), see `measureTtsLevel` in `src/services/ttsLevel.ts`.

| Style | Phrases | Peak (dBFS) | Voiced RMS (dBFS) | Crest (dB) |
|-------|---------|-------------|-------------------|------------|
| F1 | 5 | -13.3 … -15.8 | -26.2 … -27.6 | 10-14 |
| F2 | 5 | -10.6 … -18.2 | -26.0 … -39.8 | 14-22 |
| M1 | 5 | -8.8 … -16.0 | -25.4 … -30.9 | 13-19 |
| M2 | 4* | -8.8 … -15.9 | -25.5 … -30.8 | 15-20 |

\* One M2 render ("Hello world") came out near-silent (-99 dBFS). The
normalizer leaves renders like that alone.

Reference levels for the rest of the kit:

| Source | Setting | Peak |
|--------|---------|------|
| 303 voices (open303 / jc303 / highfid) | LEVEL 1.0, canonical pattern | 0.822 (-1.7 dBFS), see `docs/audio-engine/303-voices.md` |
| 303 voices | LEVEL 0.85 | ≈0.70 (-3.1 dBFS) |
| Drumkit kick | volume 1, velocity 1 | ≈1.0 (0 dBFS), unit-amplitude sine body |
| TTS bank, before | volume 0.9 | -9.7 … -19 dBFS |

## Causes

1. **No level stage after the vocoder.** `SupertonicService.generate` returned
   the vocoder tensor as is, and `useLyricHandlers.renderBank` (the only
   generation path; it serves manual TTS, "Generate vocals" and AISongData
   imports, whose `ttsText` only names the bank) loaded it straight into the
   bank.
2. **Stretch mode skipped `volume`.** Loop and wavetable banks apply
   `params.volume` on a per-note `GainNode`. The stretch (Rubber Band) voice
   went `worklet → VoiceFXStrip → master` with no gain stage, so the knob and
   its automation did nothing there. The offline vocal host
   (`src/audio/offline/vocal/offlineVocalHost.ts`) reuses the live trigger,
   so bounces were wrong the same way. The dry renderer for loop banks
   (`patternRenderer.renderSamplerBankPattern`) already used
   `velocity × volume`.

## Fix

- `src/services/ttsLevel.ts`: every generated phrase is scaled to a
  **voiced RMS of -16 dBFS**. The gain is capped so the **sample peak stays at or
  under -1 dBFS** and the **boost stays at or under +24 dB**. Renders under -60 dBFS
  peak are left alone. `SupertonicService.generate` applies it, so the buffer
  that is loaded, aligned, and bounced is already levelled.
- `VoiceFXStrip.updateVolume` sets the strip output, and `playSamplerVoice` calls it on every stretch
  trigger with `params.volume`. The volume is post-fader, so the reverb and
  delay sends follow it, the same as loop mode. Harmony voices pass their own scaled
  volume through the same parameter.

After the fix, at bank volume 0.9 (same 19 renders, M2 silent one excluded):

| | Peak (dBFS) | Voiced RMS (dBFS) |
|-|-------------|-------------------|
| TTS bank, volume 0.9 | -1.9 … -6.6 | -16.9 … -23.6 |
| 303, LEVEL 0.85 | ≈-3.1 | — |
| Kick, volume 1 | ≈0 | — |

A single voice can't clip at volume ≤ 1 (peak ceiling -1 dBFS). Overlapping
retriggers and harmonies sum the same way they do for any other sampler
source.

## Notes for existing songs

- The compensation applies when a phrase is generated. A bank generated before
  this change keeps its old level until it is generated again. Use "Generate"
  or "Generate vocals".
- Stretch-mode banks used to play at unity. They now play at their `volume`,
  which is 0.8 by default and 1.0 for AI-song imports. The +8 … +17 dB TTS
  compensation more than covers that.
- Recommended starting point: bank volume **0.8-0.9** for a lead vocal guide
  next to 303s at 0.8-0.85.

Tests: `src/services/__tests__/ttsLevel.test.ts`,
`src/hooks/audioEngine/samplerPlayback/__tests__/stretchVolume.test.ts`.
