/**
 * The click-track song of #1828: 120 BPM, a step to 90 at bar 5 and a ramp back
 * to 120 over bars 9–12. Its step times are worked out here by hand, without
 * the tempo map, so the renders are checked against the maths and not against
 * the code they use.
 */
import type { SongTempoMap } from '@/types/song';

export const CLICK_BPM = 120;
export const CLICK_BARS = 16;

export const CLICK_TEMPO_MAP: SongTempoMap = {
    tempo: [
        { id: 'a', beat: 16, bpm: 90, curve: 'step' },
        { id: 'b', beat: 32, bpm: 90, curve: 'ramp' },
        { id: 'c', beat: 48, bpm: 120, curve: 'step' },
    ],
    meter: [],
};

/** Seconds of steps 0 … `count` (inclusive). */
export function expectedStepSeconds(count: number): number[] {
    return Array.from({ length: count + 1 }, (_, step) => {
        const beat = step / 4;
        const atBar5 = 16 * (60 / 120);
        const atBar9 = atBar5 + 16 * (60 / 90);
        // ∫ 60 / (90 + 30·b/16) db over the ramp's 16 beats.
        const ramp = (b: number) => 32 * Math.log((90 + (30 * b) / 16) / 90);
        if (beat <= 16) return beat * 0.5;
        if (beat <= 32) return atBar5 + (beat - 16) * (60 / 90);
        if (beat <= 48) return atBar9 + ramp(beat - 32);
        return atBar9 + ramp(16) + (beat - 48) * 0.5;
    });
}
