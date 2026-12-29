/**
 * Song steps → audio frames for audio clips (#1629 D4): the arithmetic the live
 * player and the offline render share, so both put a clip on the same frame.
 *
 * Steps follow the transport clock (`clock-processor.ts`): a 16th is
 * `T = 60 / (tempo · 4)` seconds, and swing moves `swing · T / 2` from every
 * odd step to the even step before it, by the parity of the clock's absolute
 * step count. A pair of steps is always `2T`.
 *
 * An audio clip with `warp: 'off'` plays its source in real time from its
 * anchor — `offsetSteps` before its left edge, where source frame
 * `offsetFrames` sounds — so the source frame at any song step follows from
 * the seconds between the anchor and that step.
 *
 * In a song whose tempo changes (#1828) the clock carries its tempo map, and
 * every one of these asks the map instead: a step's place is its beat, a
 * swung step's half the swing later, and the source still runs in real time.
 */

import { swungStep } from '@/arrangement/stepTiming';
import { STEPS_PER_BEAT, type TempoMap } from '@/arrangement/tempoMap';
import type { AudioClip } from '@/types/song';
import type { PlayedClip } from '@/arrangement/takes';
import { DECLICK_LEFT, DECLICK_RIGHT, joinFrames, type ClipVoiceSpec } from '@/shared/rt/audioClipVoice';

export interface StepClock {
    tempo: number;
    /** Clock swing, 0 (straight) … 1 (`swingPercentToClock`). */
    swing: number;
    /** The song's tempo map, when its tempo changes. `tempo` is not read then. */
    map?: TempoMap;
}

/** `clock` with the song's map, for a song whose tempo changes; `clock` itself otherwise. */
export function songStepClock(tempo: number, swing: number, map: TempoMap | null | undefined): StepClock {
    return map?.hasTempoEvents ? { tempo, swing, map } : { tempo, swing };
}

const mapSeconds = (map: TempoMap, step: number) => map.beatToSeconds(step / STEPS_PER_BEAT);

/**
 * Seconds from song step `from` to `to` (`to ≥ from`); `fromParity` is the
 * clock parity of `from` (0 = even).
 */
export function stepSpanSeconds(from: number, to: number, fromParity: number, clock: StepClock): number {
    if (clock.map) {
        const end = Math.max(from, to);
        return mapSeconds(clock.map, swungStep(end, fromParity + end - from, clock.swing))
            - mapSeconds(clock.map, swungStep(from, fromParity, clock.swing));
    }
    const T = 60 / (Math.max(1, clock.tempo) * 4);
    const n = Math.max(0, to - from);
    let seconds = n * T;
    if (n % 2 === 1) {
        // An odd span from an even step ends after its long step; from an odd one, after a short one.
        const shift = clock.swing * T * 0.5;
        seconds += (fromParity & 1) === 0 ? shift : -shift;
    }
    return seconds;
}

/**
 * Seconds from song step 0 to song step `step`, which may be fractional (a
 * point inside a step: the step's length is spread evenly over it) or
 * negative (an anchor before the song start). Song step 0 is on even clock
 * parity, as in the offline render. For whole steps,
 * `songStepSeconds(b) - songStepSeconds(a)` is `stepSpanSeconds(a, b, a & 1)`.
 */
export function songStepSeconds(step: number, clock: StepClock): number {
    if (clock.map) {
        const whole = Math.floor(step);
        const half = clock.swing / 2;
        const odd = (whole & 1) === 1;
        return mapSeconds(clock.map, swungStep(whole, whole, clock.swing) + (step - whole) * (odd ? 1 - half : 1 + half));
    }
    const T = 60 / (Math.max(1, clock.tempo) * 4);
    const shift = clock.swing * T * 0.5;
    const whole = Math.floor(step);
    const odd = (whole & 1) === 1;
    return whole * T + (odd ? shift : 0) + (step - whole) * (odd ? T - shift : T + shift);
}

/** The (fractional) song step `seconds` after song step 0: the inverse of `songStepSeconds`. */
export function songStepAtSeconds(seconds: number, clock: StepClock): number {
    if (clock.map) {
        // The straight position, then the same pairing of a long and a short step.
        const at = clock.map.secondsToBeat(seconds) * STEPS_PER_BEAT;
        const long = 1 + clock.swing / 2;
        const pair = 2 * Math.floor(at / 2);
        return at - pair < long ? pair + (at - pair) / long : pair + 1 + (at - pair - long) / Math.max(1e-9, 2 - long);
    }
    const T = 60 / (Math.max(1, clock.tempo) * 4);
    const long = T + clock.swing * T * 0.5;
    const pair = Math.floor(seconds / (2 * T));
    const rest = seconds - pair * 2 * T;
    return rest < long ? 2 * pair + rest / long : 2 * pair + 1 + (rest - long) / Math.max(1e-9, 2 * T - long);
}

/**
 * The source frame (fractional) a `warp: 'off'` clip plays at song step
 * `step`, in the media's own frames. It may lie outside the media (before its
 * first frame or past its last), where the clip is silent.
 */
export function clipSourceFrameAt(clip: AudioClip, step: number, clock: StepClock, mediaRate: number): number {
    return clip.offsetFrames + (songStepSeconds(step, clock) - songStepSeconds(clipAnchorStep(clip), clock)) * mediaRate;
}

/** The anchor step of a clip: where source frame `offsetFrames` sounds. */
export function clipAnchorStep(clip: AudioClip): number {
    return clip.startStep - (clip.offsetSteps ?? 0);
}

/** `stepSpanSeconds` in either direction: negative when `to` is before `from`. */
function signedSpanSeconds(from: number, to: number, parityAt: (step: number) => number, clock: StepClock): number {
    return to >= from ? stepSpanSeconds(from, to, parityAt(from), clock) : -stepSpanSeconds(to, from, parityAt(to), clock);
}

/**
 * Where a voice for `clip` starting at song step `pos` (context frame
 * `frame`) reads and stops. `parityAt(step)` is the clock parity of a song step.
 *
 * `joined` says the step before `pos` played too, so a comp's part that begins
 * here is crossfaded with the one before it: the voice starts ahead of `frame`.
 */
export function clipVoiceSpec(
    clip: PlayedClip,
    pos: number,
    frame: number,
    parityAt: (step: number) => number,
    clock: StepClock,
    contextRate: number,
    media: { sampleRate: number; frames: number },
    joined = false,
): { spec: ClipVoiceSpec; sourceStart: number } | null {
    const end = clip.startStep + clip.lengthSteps;
    if (pos < clip.startStep || pos >= end) return null;
    const { part } = clip;
    const left = part ? part.clipStart : clip.startStep;
    const right = part ? part.clipEnd : end;
    const rate = media.sampleRate / contextRate;
    const anchor = clipAnchorStep(clip);
    const sourceAt = (step: number) => clip.offsetFrames + signedSpanSeconds(anchor, step, parityAt, clock) * media.sampleRate;
    const joinIn = joined && part?.joinIn && pos === clip.startStep ? joinFrames(contextRate) : 0;
    const source = sourceAt(pos) - joinIn * rate;
    const exact = rate === 1;
    const sourceStart = exact ? Math.round(source) : Math.floor(source);
    const clipStartFrame = frame - Math.round(stepSpanSeconds(left, pos, parityAt(left), clock) * contextRate);
    const { partEnd, clipEnd } = voiceEnds(clip, pos, frame, parityAt(pos), clock, contextRate);
    // An edge that cuts the source mid-way gets a declick; the source's own start and end do not.
    const declickEdges = (sourceAt(left) >= 0.5 ? DECLICK_LEFT : 0)
        | (sourceAt(right) <= media.frames - 0.5 ? DECLICK_RIGHT : 0);
    return {
        sourceStart,
        spec: {
            startFrame: frame - joinIn,
            endFrame: partEnd,
            clipStartFrame,
            clipEndFrame: clipEnd,
            partEndFrame: partEnd,
            joinInFrames: joinIn,
            joinOutFrames: part?.joinOut ? joinFrames(contextRate) : 0,
            fadeInFrames: Math.round((clip.fadeInFrames ?? 0) / rate),
            fadeOutFrames: Math.round((clip.fadeOutFrames ?? 0) / rate),
            gain: clip.gainDb <= -96 ? 0 : Math.pow(10, clip.gainDb / 20),
            rate,
            frac: exact ? 0 : source - sourceStart,
            leadFrames: Math.max(0, -sourceStart),
            sourceFrames: Math.max(0, media.frames - Math.max(0, sourceStart)),
            declickEdges,
        },
    };
}

/** The frames a voice at song step `pos` ends on, and its clip does: the same but for a comp's parts. */
export function voiceEnds(
    clip: PlayedClip,
    pos: number,
    frame: number,
    parity: number,
    clock: StepClock,
    contextRate: number,
): { partEnd: number; clipEnd: number } {
    const at = (end: number) => frame + Math.round(stepSpanSeconds(pos, end, parity, clock) * contextRate);
    const partEnd = at(clip.startStep + clip.lengthSteps);
    return { partEnd, clipEnd: clip.part ? at(clip.part.clipEnd) : partEnd };
}
