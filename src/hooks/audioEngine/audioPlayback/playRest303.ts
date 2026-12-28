/**
 * ReBirth rest steps of RBS-imported 303 parts (divergence 2,
 * docs/audio-engine/openrb338-voice.md): the step handler's dispatch and the
 * engine call. Only the openrb-338 voice plays them.
 */

import type { AudioEngine, Note, PartSequence, SynthParams } from "../../../types";
import { noteToMidi } from "../../../utils/musicTheory";
import { getPitchOffsetSemitones, transposeMidi } from "../../../utils/pitchOffset";
import { restAsNote, restStepAt } from "../../../utils/restSteps";
import { resolveEffectiveParams } from "./playSynth";
import type { PlayRest303Fn, PlaybackRefs, SynthNoteParams, SynthTrack } from "./types";

/**
 * A rest at `time`, its note-off `durationSteps` steps later, both from the
 * tempo, swing and step length the notes use. The pitch and velocity map as
 * `playSynth` maps a note's (TUNE in semitones, `round(velocity * 127)`), and
 * the part's params apply first as they would for a note on that step. Only
 * the 303 route takes it: BASS 2, and SYNTH A / B on `303-saw` / `303-sqr`;
 * there it reaches the openrb-338 voice alone (Open303Oscillator.rest). Every
 * other voice hears nothing, as before. `slide` marks a sliding rest
 * (divergence 3), after which the next note arrives legato.
 */
export function createPlayRest303(
  refs: Pick<PlaybackRefs, "open303ManagerRef">,
): PlayRest303Fn {
  return (params, note, time, durationSteps, stepTime, track, noteParams, slide = false) => {
    const manager = refs.open303ManagerRef.current;
    if (!manager) return;
    const midi = noteToMidi(note);
    if (midi === null) return;
    const effectiveParams = resolveEffectiveParams(params, noteParams);
    const engineMidi = transposeMidi(midi, getPitchOffsetSemitones(effectiveParams));
    const velocity = Math.round((noteParams?.velocity ?? 0.8) * 127);
    const offTime = time + durationSteps * stepTime;
    const wave = params.waveform === "303-sqr" ? "sqr" : params.waveform === "303-saw" ? "saw" : null;
    if (track === "bass2") {
      if (manager.isBass2Ready()) manager.restBass2(engineMidi, velocity, time, offTime, slide);
    } else if (track === "partB" && wave) {
      if (manager.isBass1Ready()) {
        manager.applyBass1Params(effectiveParams, wave, noteParams?.knobsAt, noteParams?.volumeAt);
        manager.restBass1(engineMidi, velocity, time, offTime, slide);
      }
    } else if (track === "partA" && wave) {
      if (manager.isLead303Ready()) {
        manager.applyLead303Params(effectiveParams, wave, noteParams?.knobsAt, noteParams?.volumeAt);
        manager.restLead303(engineMidi, velocity, time, offTime, slide);
      }
    }
  };
}

/**
 * The step handler's half: where step `index` of `seq` is empty and has rest
 * data, send it through `engine.playRest303` with the params and per-step
 * note params a note there would get. Nothing when a WAM plugin plays the
 * track, or when the engine has no 303 route.
 */
export function sendRestStep(
  engine: Pick<AudioEngine, "playRest303">,
  track: SynthTrack,
  seq: PartSequence,
  index: number,
  time: number,
  stepTime: number,
  wamHost: { takesOverTrack(track: SynthTrack): boolean } | null | undefined,
  paramsFor: (lengthSteps: number) => SynthParams,
  noteParamsFor: (note: Note) => SynthNoteParams,
): void {
  const rest = restStepAt(seq, index);
  if (!rest || !engine.playRest303 || wamHost?.takesOverTrack(track)) return;
  const params = paramsFor(rest.length);
  engine.playRest303(params, rest.note, time, rest.length, stepTime, track, noteParamsFor(restAsNote(rest)), rest.slide === true);
}
