/**
 * Ceiling guard and channel labelling for the master stem of a stem export.
 *
 * The per-track stems are dry on purpose. The master stem is the one file a
 * listener hears, so it must not leave the exporter distorted: it is measured
 * at the same 8× true-peak factor the loudness stage uses, brought under the
 * ceiling when it is over, and measured again on the exact samples that get
 * encoded. A dual-mono sum is written as a mono file instead of being labelled
 * stereo.
 */
import {
    analyzeLoudness,
    applyMasterLoudnessOffline,
    dbToLinear,
} from '../audio/loudness/offline';
import { loadLimiterSettings } from '../audio/loudness/settings';
import type { LimiterSettings } from '../audio/loudness/types';

/** The ceiling a master stem holds unless the caller asks for another. */
export const MASTER_EXPORT_CEILING_DBTP = -1;

/** dB above the ceiling the measurement may read before the guard acts. */
const CEILING_TOLERANCE_DB = 0.005;
/** dB the trim aims below the ceiling so 16-bit rounding cannot lift it back over. */
const TRIM_MARGIN_DB = 0.01;
const MAX_TRIM_PASSES = 4;
const TRUE_PEAK_FACTOR = 8;

/** What a master stem reads at one point of the export. */
export interface MasterPeakReading {
    /** Inter-sample peak at 8× oversampling, dBTP (`-Infinity` for silence). */
    truePeakDbtp: number;
    /** Sample peak, dBFS. */
    samplePeakDb: number;
    /** Samples at or beyond full scale — what a WAV encoder clips onto the rail. */
    clippedSamples: number;
}

/**
 * How the master reached its ceiling.
 *
 * - `unlimited` — an explicit dry-exclusive master: no ceiling was asked for.
 * - `held` — it was already under the ceiling; no sample was touched.
 * - `limited` — the true-peak limiter ran over it here.
 * - `trimmed` — a final linear gain took off the last overshoot.
 */
export type MasterCeilingAction = 'unlimited' | 'held' | 'limited' | 'trimmed' | 'limited+trimmed';

export interface MasterStemReport {
    /** Channels in `master.wav`: 1 for a dual-mono sum, else 2. */
    channels: 1 | 2;
    /** Left and right agreed to within one least-significant bit of the chosen depth. */
    dualMono: boolean;
    /** Ceiling the master was held to; null for an unlimited dry-exclusive master. */
    ceilingDbtp: number | null;
    ceilingAction: MasterCeilingAction;
    /** The master as the bounce (or the dry sum) delivered it, before this guard. */
    incoming: MasterPeakReading;
    /** The samples encoded into `master.wav`. */
    encoded: MasterPeakReading;
}

export function measureMasterPeak(
    channels: readonly Float32Array[],
    sampleRate: number,
): MasterPeakReading {
    const report = analyzeLoudness(channels, sampleRate, TRUE_PEAK_FACTOR);
    let clippedSamples = 0;
    for (const channel of channels) {
        for (let i = 0; i < channel.length; i += 1) {
            const value = channel[i];
            if (value >= 1 || value <= -1) clippedSamples += 1;
        }
    }
    return { truePeakDbtp: report.truePeak, samplePeakDb: report.samplePeak, clippedSamples };
}

/**
 * Limiter settings for a master bounce: the user's persisted curve, but always
 * on, never the monitor-only hard clip, and never above the export ceiling. A
 * limiter that is bypassed live (metering only) must not ship a bypassed file.
 */
export function resolveExportLimiter(
    ceilingDbtp?: number,
    saved: LimiterSettings = loadLimiterSettings(),
): LimiterSettings {
    return {
        ...saved,
        enabled: true,
        monitorOnly: false,
        ceilingDbtp: ceilingDbtp ?? Math.min(saved.ceilingDbtp, MASTER_EXPORT_CEILING_DBTP),
        detectOversample: TRUE_PEAK_FACTOR,
    };
}

export interface EnforceCeilingOptions {
    /** Limiter settings whose ceiling is the one to hold (see `resolveExportLimiter`). */
    limiter: LimiterSettings;
    /** True when the limiter already ran over these samples (the graph's loudness stage). */
    alreadyLimited: boolean;
}

export interface EnforceCeilingResult {
    action: Exclude<MasterCeilingAction, 'unlimited'>;
    before: MasterPeakReading;
    after: MasterPeakReading;
}

/**
 * Bring `channels` (in place) to `limiter.ceilingDbtp`. A master that is over
 * and has not been limited goes through the true-peak limiter; whatever
 * overshoot remains after that is removed with a plain gain, which cannot
 * raise a peak. Each step is followed by a fresh measurement.
 */
export function enforceMasterCeiling(
    channels: Float32Array[],
    sampleRate: number,
    { limiter, alreadyLimited }: EnforceCeilingOptions,
): EnforceCeilingResult {
    const ceiling = limiter.ceilingDbtp;
    const before = measureMasterPeak(channels, sampleRate);
    let current = before;
    let limited = false;
    let trimmed = false;

    const over = (reading: MasterPeakReading) => reading.truePeakDbtp > ceiling + CEILING_TOLERANCE_DB;

    if (over(current) && !alreadyLimited) {
        applyMasterLoudnessOffline(channels, sampleRate, limiter);
        limited = true;
        current = measureMasterPeak(channels, sampleRate);
    }

    for (let pass = 0; pass < MAX_TRIM_PASSES && over(current); pass += 1) {
        const gain = dbToLinear(ceiling - current.truePeakDbtp - TRIM_MARGIN_DB);
        for (const channel of channels) {
            for (let i = 0; i < channel.length; i += 1) channel[i] *= gain;
        }
        trimmed = true;
        current = measureMasterPeak(channels, sampleRate);
    }

    const action = limited && trimmed ? 'limited+trimmed' : limited ? 'limited' : trimmed ? 'trimmed' : 'held';
    return { action, before, after: current };
}

/** One least-significant bit of a PCM depth, as a float. */
export function lsbOf(bitDepth: number): number {
    return 2 ** -(bitDepth - 1);
}

/** True when a stereo pair differs by no more than one LSB anywhere. */
export function isDualMono(
    channels: readonly Float32Array[],
    bitDepth: number,
): boolean {
    if (channels.length !== 2) return false;
    const [left, right] = channels;
    const tolerance = lsbOf(bitDepth);
    for (let i = 0; i < left.length; i += 1) {
        if (Math.abs(left[i] - right[i]) > tolerance) return false;
    }
    return true;
}

/** Mid of a stereo pair — never louder than the louder channel, so no peak rises. */
export function sumToMono(channels: readonly Float32Array[]): Float32Array {
    const [left, right] = channels;
    const mono = new Float32Array(left.length);
    for (let i = 0; i < mono.length; i += 1) mono[i] = (left[i] + right[i]) * 0.5;
    return mono;
}

/** `+2.3 dBTP` / `-1.0 dBTP` / `-∞ dBTP` for UI text and metadata notes. */
export function formatTruePeak(db: number): string {
    if (!Number.isFinite(db)) return '−∞ dBTP';
    const rounded = Math.round(db * 10) / 10;
    return `${rounded > 0 ? '+' : rounded < 0 ? '−' : ''}${Math.abs(rounded).toFixed(1)} dBTP`;
}

/**
 * The dry fallback, in words: what the user is about to download and what the
 * true peak of the dry sum measured, before and after the ceiling guard.
 */
export function describeDryFallback(reason: string, master: MasterStemReport): string {
    const channel = master.channels === 1 ? 'mono' : 'stereo';
    const incoming = formatTruePeak(master.incoming.truePeakDbtp);
    const encoded = formatTruePeak(master.encoded.truePeakDbtp);
    const ceiling = master.ceilingDbtp;
    const clipped = master.incoming.clippedSamples;
    const raw = clipped > 0
        ? `The dry sum measured ${incoming} with ${clipped.toLocaleString('en-US')} samples at or past full scale`
        : `The dry sum measured ${incoming}`;
    const kept = ceiling === null
        ? `it is written unlimited (${encoded}).`
        : `it was limited to ${formatTruePeak(ceiling)} for the file (${encoded} measured).`;
    return `The live-patch master bounce failed (${reason}). The master stem is the dry sum — `
        + `no master FX — as a ${channel} file. ${raw}; ${kept}`;
}
