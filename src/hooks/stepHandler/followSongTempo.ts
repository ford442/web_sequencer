/**
 * What keeps its own time between steps, on a step of the song (#1828): the
 * PCF patterns count steps for themselves at the transport's tempo, and take
 * each step with its time while the song's tempo map runs the clock.
 */
import { broadcastPcfMapped, broadcastPcfStep } from '../../audio/pcf/pcfInsert';
import type { StepTiming } from '../../arrangement/stepTiming';
import type { PcfEffect } from '../../engines/PcfEffect';
import { songClock } from '../../midi/clock/songClock';
import { transportClockController } from '../../midi/clock/TransportClockController';

/** `timing` is the song's from this step on, or undefined when the clock runs on `tempo`. */
export function followSongTempo(
    pcf: PcfEffect | null, timing: StepTiming | undefined, absStep: number, time: number, tempo: number,
): void {
    if (!timing) {
        songClock.offSong();
        broadcastPcfMapped(pcf, false, tempo, absStep);
        return;
    }
    broadcastPcfMapped(pcf, true, tempo, absStep);
    // Pattern PCFs do not swing: an odd step is sent ahead, with the even one before it.
    if (absStep % 2 === 0) {
        broadcastPcfStep(pcf, absStep, time);
        broadcastPcfStep(pcf, absStep + 1, time + timing.at(1));
    } else if (transportClockController.startStep === absStep) {
        broadcastPcfStep(pcf, absStep, time);
    }
}
