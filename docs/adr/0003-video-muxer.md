# ADR 0003: Muxer for the video export

**Status:** Accepted
**Date:** 2026-12-27
**Used by:** STAGE's video export ([docs/stage.md](../stage.md))

## Context

WebCodecs gives encoded packets, not a file. Something has to write the container around them. It has
to be compatible with GPL-3.0-or-later, its size has to be known, and it has to keep sound and picture
within one frame of each other at 60 fps for a whole song. The input is always the same: one video
track at a constant frame rate, one audio track, both encoded before the file is finished.

## Decision

**A small MP4 writer in this repo** (`src/stage/export/mp4.ts`), for H.264 or VP9 video with AAC or
Opus sound. No runtime dependency is added.

### Options

| | mediabunny 1.66.8 | mp4-muxer 5.2.2 (webm-muxer 5.1.4) | In-repo writer (chosen) |
|---|---|---|---|
| Licence | MPL-2.0 (fine with GPL-3.0-or-later) | MIT (fine) | GPL-3.0-or-later, ours |
| Bundle | 153 KB raw / 31.9 KB brotli (MP4 output of encoded packets only) | 37.7 KB raw / 8.7 KB brotli | about 4 KB raw |
| Upkeep | maintained | deprecated in favour of mediabunny | ours: 232 lines |
| Codecs | nearly all | H.264, HEVC, VP9, AV1; AAC, Opus | H.264, VP9; AAC, Opus |

Sizes were measured with this repo's Vite: minified, tree-shaken to what the export would use.

The deciding points: the maintained library is larger than everything else STAGE loads put together,
for a job with one fixed shape; the small one is no longer maintained, so taking it means owning it
anyway. What is left is a list of boxes from a stable standard, which tests can read back.

### Why MP4 and not WebM

The sites a clip is posted to take MP4 everywhere and WebM in some places. VP9 and Opus are allowed in
MP4, so a browser without an H.264 or AAC encoder still writes the same container.

## What the writer does

- `moov` before `mdat`, so a clip plays before it has loaded completely.
- Exact sample times: the video timescale is a multiple of the frame rate and the audio timescale is
  the sample rate. Nothing is rounded to milliseconds, so nothing drifts.
- An edit list cuts what the audio encoder puts in front of the sound (Opus pre-skip, AAC priming).
- Frames an encoder hands out in another order than they are shown get their composition offsets
  (`ctts`).
- `colr` says full-range BT.709 / sRGB, which is what the encoder was given.

## Consequences

- No fragmented MP4, no more than one track of each kind, no subtitles or chapters. If the export ever
  needs those, mediabunny is the next step, and only `mp4.ts` and its caller change.
- `mp4.test.ts` reads the boxes back; `tests/stage.spec.ts` decodes a three-minute file in the browser
  and compares flash and click. The file also opened in ffmpeg during development.
- AAC priming is measured on the encoder at hand (a click is encoded and decoded again), because AAC
  streams do not state it.
