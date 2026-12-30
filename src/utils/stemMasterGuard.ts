/**
 * Ceiling guard and channel labelling for the master stem of a stem export.
 *
 * The per-track stems are dry on purpose. The master stem is the one file a
 * listener hears, so it must not leave the exporter distorted: it is measured
 * at the same 8× true-peak factor the loudness stage uses, brought under the
 * ceiling when it is over, and the report describes the exact samples that get
 * encoded. A pass over a long song is expensive, so a reading is carried along
 * for as long as the samples it describes stay untouched (#1849). A dual-mono
 * sum is written as a mono file instead of being labelled stereo.
 */
import {
    analyzeLoudness,
    applyMasterLoudnessOffline,
    dbToLinear,
    type LoudnessReport,
    type MasterLoudnessRenderResult,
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
/** True-peak oversampling of every master reading of an export. */
export const TRUE_PEAK_FACTOR = 8;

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

/** The guard's one full measurement: loudness and true peak at `TRUE_PEAK_FACTOR`. */
export function measureMaster(channels: readonly Float32Array[], sampleRate: number): LoudnessReport {
    return analyzeLoudness(channels, sampleRate, TRUE_PEAK_FACTOR);
}

/**
 * What the loudness stage read on the samples it left, for use in place of a
 * fresh `measureMaster`. Null when there is none, or it was taken at another factor.
 */
export function readingAfterStage(stage: MasterLoudnessRenderResult | null | undefined): LoudnessReport | null {
    return stage?.settings?.detectOversample === TRUE_PEAK_FACTOR ? stage.after : null;
}

/** Peak summary of `channels`. `reading` is their `measureMaster`; without it they are measured here. */
export function measureMasterPeak(
    channels: readonly Float32Array[],
    sampleRate: number,
    reading: Pick<LoudnessReport, 'truePeak' | 'samplePeak'> = measureMaster(channels, sampleRate),
): MasterPeakReading {
    let clippedSamples = 0;
    for (const channel of channels) {
        for (let i = 0; i < channel.length; i += 1) {
            const value = channel[i];
            if (value >= 1 || value <= -1) clippedSamples += 1;
        }
    }
    return { truePeakDbtp: reading.truePeak, samplePeakDb: reading.samplePeak, clippedSamples };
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
    /** `measureMaster` of exactly these samples, when the caller has it. */
    reading?: LoudnessReport | null;
}

export interface EnforceCeilingResult {
    action: Exclude<MasterCeilingAction, 'unlimited'>;
    before: MasterPeakReading;
    after: MasterPeakReading;
    /** `measureMaster` of the samples as this guard left them. */
    reading: LoudnessReport;
}

/**
 * Bring `channels` (in place) to `limiter.ceilingDbtp`. A master that is over
 * and has not been limited goes through the true-peak limiter; whatever
 * overshoot remains after that is removed with a plain gain, which cannot
 * raise a peak. Samples are measured again only after a step changed them.
 */
export function enforceMasterCeiling(
    channels: Float32Array[],
    sampleRate: number,
    { limiter, alreadyLimited, reading: known }: EnforceCeilingOptions,
): EnforceCeilingResult {
    const ceiling = limiter.ceilingDbtp;
    let reading = known ?? measureMaster(channels, sampleRate);
    const before = measureMasterPeak(channels, sampleRate, reading);
    let limited = false;
    let trimmed = false;

    const over = () => reading.truePeak > ceiling + CEILING_TOLERANCE_DB;

    if (over() && !alreadyLimited) {
        const settings = { ...limiter, detectOversample: TRUE_PEAK_FACTOR };
        reading = applyMasterLoudnessOffline(channels, sampleRate, settings, reading).after;
        limited = true;
    }

    for (let pass = 0; pass < MAX_TRIM_PASSES && over(); pass += 1) {
        const gain = dbToLinear(ceiling - reading.truePeak - TRIM_MARGIN_DB);
        for (const channel of channels) {
            for (let i = 0; i < channel.length; i += 1) channel[i] *= gain;
        }
        trimmed = true;
        reading = measureMaster(channels, sampleRate);
    }

    const after = limited || trimmed ? measureMasterPeak(channels, sampleRate, reading) : before;
    const action = limited && trimmed ? 'limited+trimmed' : limited ? 'limited' : trimmed ? 'trimmed' : 'held';
    return { action, before, after, reading };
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
