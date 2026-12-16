/**
 * Gain compensation for raw Supertonic TTS output.
 *
 * The Supertonic vocoder renders speech well below the rest of the kit:
 * measured over F1/F2/M1/M2 and five phrases (5 diffusion steps), peaks land
 * at -9…-16 dBFS and the RMS of the voiced part at -26…-31 dBFS. A 303 at
 * LEVEL 0.85 peaks near -3 dBFS (reference peak 0.822 at LEVEL 1.0) and a kick
 * at volume 1 near 0 dBFS, so an un-normalized vocal bank sat 10-15 dB behind
 * them. See docs/tts/TTS_LEVELS.md.
 *
 * Every generated phrase is therefore brought to a common voiced-RMS target,
 * limited by a peak ceiling (speech crest factors run 10-22 dB, so the ceiling
 * wins on spiky phrases) and by a maximum boost (a near-silent render must not
 * be blown up into noise). The bank's `volume` knob then trims from there.
 */

/** Voiced-RMS target, -16 dBFS. */
export const TTS_TARGET_RMS = 0.158;
/** Sample-peak ceiling, -1 dBFS: leaves headroom so volume ≤ 1 never clips one voice. */
export const TTS_PEAK_CEILING = 0.891;
/** Largest boost applied, +24 dB. */
export const TTS_MAX_GAIN = 15.85;
/** Below this peak (-60 dBFS) the render is treated as silence and left alone. */
export const TTS_SILENCE_PEAK = 0.001;

/** Analysis window for the voiced-RMS estimate. */
const WINDOW_SECONDS = 0.05;
/** Windows quieter than peak × this (-40 dB) are padding / pauses, not voice. */
const ACTIVE_WINDOW_RATIO = 0.01;

export interface TtsLevelStats {
    peak: number;
    /** RMS over the voiced windows only (silence padding excluded). */
    activeRms: number;
}

export interface TtsLevelResult extends TtsLevelStats {
    /** Normalized copy of the input. */
    samples: Float32Array;
    /** Linear gain applied (1 when the render was silent). */
    gain: number;
}

/** Peak and voiced RMS of `samples`. */
export function measureTtsLevel(samples: Float32Array, sampleRate: number): TtsLevelStats {
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
        const a = Math.abs(samples[i]);
        if (a > peak) peak = a;
    }
    if (peak === 0) return { peak: 0, activeRms: 0 };

    const win = Math.max(1, Math.round(sampleRate * WINDOW_SECONDS));
    const floor = peak * ACTIVE_WINDOW_RATIO;
    const floorSq = floor * floor;
    let activeSum = 0;
    let activeCount = 0;
    for (let start = 0; start < samples.length; start += win) {
        const end = Math.min(samples.length, start + win);
        let sum = 0;
        for (let i = start; i < end; i++) sum += samples[i] * samples[i];
        const meanSq = sum / (end - start);
        if (meanSq > floorSq) {
            activeSum += sum;
            activeCount += end - start;
        }
    }
    return { peak, activeRms: activeCount > 0 ? Math.sqrt(activeSum / activeCount) : 0 };
}

/** Gain that brings a render with these stats onto the TTS level target. */
export function ttsCompensationGain({ peak, activeRms }: TtsLevelStats): number {
    if (peak < TTS_SILENCE_PEAK || activeRms <= 0) return 1;
    return Math.min(TTS_TARGET_RMS / activeRms, TTS_PEAK_CEILING / peak, TTS_MAX_GAIN);
}

/** Normalize a raw TTS render onto the shared level target (returns a new array). */
export function normalizeTtsLevel(samples: Float32Array, sampleRate: number): TtsLevelResult {
    const stats = measureTtsLevel(samples, sampleRate);
    const gain = ttsCompensationGain(stats);
    const out = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) out[i] = samples[i] * gain;
    return { ...stats, samples: out, gain };
}
