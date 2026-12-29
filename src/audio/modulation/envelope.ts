/**
 * The envelope follower: a strip's RMS level through an attack / release
 * smoother. Live it is fed from an analyser every {@link FOLLOWER_HOP_S}
 * (`FollowerPlayer`), offline from the strip's rendered audio at the same rate.
 */

import type { FollowerSource } from '@/types/modulation';

/** Time between two readings of a strip's level. */
export const FOLLOWER_HOP_S = 0.01;
/** Frames one reading averages (the analyser's window). */
export const FOLLOWER_WINDOW = 512;

/** A strip's follower level (0–1) at a time in seconds. */
export type LevelCurve = (seconds: number) => number;

type FollowerShape = Pick<FollowerSource, 'gain' | 'attackMs' | 'releaseMs'>;

/** The follower's next level, `dt` seconds after `level`, when the strip reads `rms`. */
export function followLevel(level: number, rms: number, dt: number, { gain, attackMs, releaseMs }: FollowerShape): number {
    const input = Math.min(1, rms * gain);
    const tau = (input > level ? attackMs : releaseMs) / 1000;
    return level + (input - level) * (1 - Math.exp(-dt / tau));
}

/** The level between two readings: it glides from one to the next as the second plays. */
export function glideLevel(previous: number, level: number, blend: number): number {
    return previous + (level - previous) * blend;
}

/** RMS of `channels` over `[from, to)`, mixed down to mono as an analyser does. */
function rmsOf(channels: readonly Float32Array[], from: number, to: number): number {
    let sum = 0;
    for (let i = from; i < to; i++) {
        let mix = 0;
        for (const channel of channels) mix += channel[i];
        mix /= channels.length;
        sum += mix * mix;
    }
    return to > from ? Math.sqrt(sum / (to - from)) : 0;
}

/** The level a follower gives while `channels` (the strip's output) plays, read and glided as live. */
export function followBuffer(channels: readonly Float32Array[], sampleRate: number, follower: FollowerShape): LevelCurve {
    const frames = channels[0]?.length ?? 0;
    const levels = new Float32Array(Math.floor(frames / sampleRate / FOLLOWER_HOP_S) + 1);
    let level = 0;
    for (let i = 0; i < levels.length; i++) {
        const end = Math.min(frames, Math.round(i * FOLLOWER_HOP_S * sampleRate));
        level = followLevel(level, rmsOf(channels, Math.max(0, end - FOLLOWER_WINDOW), end), FOLLOWER_HOP_S, follower);
        levels[i] = level;
    }
    return (seconds) => {
        const hops = Math.max(0, Math.min(levels.length - 1, seconds / FOLLOWER_HOP_S + 1e-6));
        const i = Math.floor(hops);
        return glideLevel(i > 0 ? levels[i - 1] : 0, levels[i], hops - i);
    };
}
