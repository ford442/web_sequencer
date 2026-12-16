/**
 * Live-vs-export timbre check for 303 voices.
 *
 * The offline render (stems, `mix.wav`, MiniMax guide tracks) does not run the
 * live 303 engine — its synth stems are a filtered oscillator. When the two
 * drift apart, the guide track sounds "untrue" to what the user heard. This
 * module reduces a render to a small per-beat profile (RMS, spectral centroid,
 * high-band energy) and compares two profiles with explicit thresholds, so a
 * script or a test can fail on an obvious timbre or automation mismatch.
 *
 * Pure TypeScript, no DOM: `pnpm run ai-song:render --compare-live` runs it on
 * the stems and the live captures, and the unit tests run it on synthetic
 * signals. See docs/ai-song-render.md § Live-vs-export timbre check.
 */

import { analyzeAudio, firstOnsetSeconds, highBandFraction, mixDown } from './audioMetrics';

export interface TimbreSegment {
    /** 1-based segment number (a beat by default). */
    index: number;
    startSeconds: number;
    rmsDbfs: number | null;
    centroidHz: number | null;
    /** Fraction of power at or above `splitHz`: how open the filter is. */
    highBand: number | null;
}

export interface TimbreProfile {
    stepSeconds: number;
    stepsPerSegment: number;
    splitHz: number;
    segments: TimbreSegment[];
}

export interface ProfileOptions {
    stepSeconds: number;
    /** 16th steps per segment. Default 4 (a beat): fine enough to follow a sweep in a 2-bar sketch. */
    stepsPerSegment?: number;
    /** Where step 0 starts in the file. Default 0. */
    offsetSeconds?: number;
    /** Split for `highBand`. Default 1 kHz, above a 303 line's fundamentals. */
    splitHz?: number;
    /** Only the first `maxSteps` steps (a live capture runs past the song). */
    maxSteps?: number;
}

export function profileTimbre(channels: readonly Float32Array[], sampleRate: number, options: ProfileOptions): TimbreProfile {
    const stepsPerSegment = options.stepsPerSegment ?? 4;
    const splitHz = options.splitHz ?? 1000;
    const offsetSeconds = options.offsetSeconds ?? 0;
    let source = channels;
    if (options.maxSteps !== undefined) {
        const end = Math.min(channels[0]?.length ?? 0, Math.round((offsetSeconds + options.maxSteps * options.stepSeconds) * sampleRate));
        source = channels.map((ch) => ch.subarray(0, end));
    }
    const metrics = analyzeAudio(source, sampleRate, { stepSeconds: options.stepSeconds, stepsPerBar: stepsPerSegment, offsetSeconds });
    const mono = mixDown(source);
    const segmentSamples = options.stepSeconds * stepsPerSegment * sampleRate;
    const offset = Math.round(offsetSeconds * sampleRate);
    const bounds = (i: number) => [offset + Math.round(i * segmentSamples), Math.min(mono.length, offset + Math.round((i + 1) * segmentSamples))];
    const segments = metrics.bars
        // A trailing sliver shorter than half a segment measures nothing useful.
        .filter((_, i) => bounds(i)[1] - bounds(i)[0] >= segmentSamples / 2)
        .map((bar, i) => {
            const [start, end] = bounds(i);
            const high = highBandFraction(mono, sampleRate, splitHz, start, end);
            return {
                index: bar.bar,
                startSeconds: bar.startSeconds,
                rmsDbfs: bar.rmsDbfs,
                centroidHz: bar.centroidHz,
                highBand: high === null ? null : Math.round(high * 1000) / 1000,
            };
        });
    return { stepSeconds: options.stepSeconds, stepsPerSegment, splitHz, segments };
}

/**
 * Profile a live capture: find where the music starts and line it up with the
 * reference (whose own first onset is `referenceOnsetSeconds`).
 */
export function profileLiveCapture(
    channels: readonly Float32Array[],
    sampleRate: number,
    options: ProfileOptions & { referenceOnsetSeconds: number },
): TimbreProfile | null {
    const onset = firstOnsetSeconds(channels, sampleRate);
    if (onset === null) return null;
    return profileTimbre(channels, sampleRate, { ...options, offsetSeconds: Math.max(0, onset - options.referenceOnsetSeconds) });
}

export interface TimbreThresholds {
    /** Segments quieter than this on either side are skipped (gaps between notes). */
    floorDb: number;
    /** Median |log2(candidate / reference centroid)| over compared segments. */
    maxCentroidOctaves: number;
    /** Largest per-segment level-normalised RMS difference (dB): envelope / accent shape. */
    maxSegmentRmsDb: number;
    /** Largest per-segment difference in `highBand` (0–1): filter opening. */
    maxHighBandDelta: number;
    /** Reference centroid must span at least this ratio before the trend is checked. */
    trendMinRatio: number;
    /** Minimum Pearson correlation of log centroids when the reference moves. */
    minTrendCorrelation: number;
    /** Candidate's log-centroid range must be at least this fraction of the reference's. */
    minTrendRangeFraction: number;
    /** Absolute level offset (dB) that fails; null = report only (stem and voice tap gain differ). */
    maxLevelOffsetDb: number | null;
}

export const DEFAULT_TIMBRE_THRESHOLDS: TimbreThresholds = {
    floorDb: -50,
    maxCentroidOctaves: 0.5,
    maxSegmentRmsDb: 6,
    maxHighBandDelta: 0.2,
    trendMinRatio: 1.3,
    minTrendCorrelation: 0.5,
    minTrendRangeFraction: 0.33,
    maxLevelOffsetDb: null,
};

export interface TimbreSegmentDiff {
    index: number;
    centroidOctaves: number | null;
    rmsShapeDb: number | null;
    highBandDelta: number | null;
}

export interface TimbreComparison {
    ok: boolean;
    /** Human-readable reasons `ok` is false. */
    failures: string[];
    comparedSegments: number;
    summary: {
        medianCentroidOctaves: number | null;
        maxSegmentRmsDb: number | null;
        maxHighBandDelta: number | null;
        levelOffsetDb: number | null;
        trendCorrelation: number | null;
        trendRangeFraction: number | null;
    };
    segments: TimbreSegmentDiff[];
}

const r = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function pearson(a: number[], b: number[]): number | null {
    const n = a.length;
    if (n < 2) return null;
    const ma = a.reduce((s, v) => s + v, 0) / n;
    const mb = b.reduce((s, v) => s + v, 0) / n;
    let num = 0;
    let da = 0;
    let db = 0;
    for (let i = 0; i < n; i++) {
        num += (a[i] - ma) * (b[i] - mb);
        da += (a[i] - ma) ** 2;
        db += (b[i] - mb) ** 2;
    }
    return da > 0 && db > 0 ? num / Math.sqrt(da * db) : null;
}

/** Compare `candidate` (e.g. the export) against `reference` (the live capture or a golden profile). */
export function compareTimbre(
    reference: TimbreProfile,
    candidate: TimbreProfile,
    thresholds: Partial<TimbreThresholds> = {},
): TimbreComparison {
    const t = { ...DEFAULT_TIMBRE_THRESHOLDS, ...thresholds };
    const failures: string[] = [];
    const count = Math.min(reference.segments.length, candidate.segments.length);
    const pairs: Array<[TimbreSegment, TimbreSegment]> = [];
    for (let i = 0; i < count; i++) {
        const ref = reference.segments[i];
        const cand = candidate.segments[i];
        if (ref.rmsDbfs === null || cand.rmsDbfs === null || ref.rmsDbfs < t.floorDb || cand.rmsDbfs < t.floorDb) continue;
        pairs.push([ref, cand]);
    }

    const audibleRef = reference.segments.slice(0, count).filter((s) => s.rmsDbfs !== null && s.rmsDbfs >= t.floorDb).length;
    if (audibleRef > 0 && pairs.length < audibleRef / 2) {
        failures.push(`only ${pairs.length} of ${audibleRef} audible reference segments are audible in the candidate`);
    }

    const meanRef = pairs.length ? pairs.reduce((s, [a]) => s + a.rmsDbfs!, 0) / pairs.length : 0;
    const meanCand = pairs.length ? pairs.reduce((s, [, b]) => s + b.rmsDbfs!, 0) / pairs.length : 0;
    const segments: TimbreSegmentDiff[] = pairs.map(([a, b]) => ({
        index: a.index,
        centroidOctaves: a.centroidHz && b.centroidHz ? r(Math.log2(b.centroidHz / a.centroidHz)) : null,
        rmsShapeDb: r((b.rmsDbfs! - meanCand) - (a.rmsDbfs! - meanRef), 2),
        highBandDelta: a.highBand !== null && b.highBand !== null ? r(b.highBand - a.highBand) : null,
    }));

    const octaves = segments.flatMap((s) => (s.centroidOctaves === null ? [] : [Math.abs(s.centroidOctaves)]));
    const medianCentroidOctaves = octaves.length ? r(median(octaves)) : null;
    const rmsShapes = segments.flatMap((s) => (s.rmsShapeDb === null ? [] : [Math.abs(s.rmsShapeDb)]));
    const maxSegmentRmsDb = rmsShapes.length ? Math.max(...rmsShapes) : null;
    const highDeltas = segments.flatMap((s) => (s.highBandDelta === null ? [] : [Math.abs(s.highBandDelta)]));
    const maxHighBandDelta = highDeltas.length ? Math.max(...highDeltas) : null;
    const levelOffsetDb = pairs.length ? r(meanCand - meanRef, 2) : null;

    if (medianCentroidOctaves !== null && medianCentroidOctaves > t.maxCentroidOctaves) {
        failures.push(`timbre: centroid differs by a median ${medianCentroidOctaves} octaves (limit ${t.maxCentroidOctaves})`);
    }
    if (maxSegmentRmsDb !== null && maxSegmentRmsDb > t.maxSegmentRmsDb) {
        const worst = segments.find((s) => Math.abs(s.rmsShapeDb ?? 0) === maxSegmentRmsDb)!;
        failures.push(`envelope: segment ${worst.index} level shape is off by ${maxSegmentRmsDb} dB (limit ${t.maxSegmentRmsDb})`);
    }
    if (maxHighBandDelta !== null && maxHighBandDelta > t.maxHighBandDelta) {
        const worst = segments.find((s) => Math.abs(s.highBandDelta ?? 0) === maxHighBandDelta)!;
        failures.push(`filter: segment ${worst.index} energy above ${reference.splitHz} Hz differs by ${maxHighBandDelta} (limit ${t.maxHighBandDelta})`);
    }
    if (t.maxLevelOffsetDb !== null && levelOffsetDb !== null && Math.abs(levelOffsetDb) > t.maxLevelOffsetDb) {
        failures.push(`level: candidate is ${levelOffsetDb} dB off the reference (limit ${t.maxLevelOffsetDb})`);
    }

    // Automation: when the reference's brightness moves, the candidate's must move with it.
    const withCentroids = pairs.filter(([a, b]) => a.centroidHz && b.centroidHz);
    const logRef = withCentroids.map(([a]) => Math.log2(a.centroidHz!));
    const logCand = withCentroids.map(([, b]) => Math.log2(b.centroidHz!));
    const refRange = logRef.length ? Math.max(...logRef) - Math.min(...logRef) : 0;
    const candRange = logCand.length ? Math.max(...logCand) - Math.min(...logCand) : 0;
    let trendCorrelation: number | null = null;
    let trendRangeFraction: number | null = null;
    if (withCentroids.length >= 3 && refRange >= Math.log2(t.trendMinRatio)) {
        const corr = pearson(logRef, logCand);
        trendCorrelation = corr === null ? null : r(corr);
        trendRangeFraction = r(candRange / refRange);
        if (trendCorrelation === null || trendCorrelation < t.minTrendCorrelation) {
            failures.push(`automation: the centroid does not follow the reference's movement (correlation ${trendCorrelation ?? 'n/a'}, limit ${t.minTrendCorrelation})`);
        }
        if (trendRangeFraction < t.minTrendRangeFraction) {
            failures.push(`automation: the sweep is flattened to ${Math.round(trendRangeFraction * 100)}% of the reference's range (limit ${Math.round(t.minTrendRangeFraction * 100)}%)`);
        }
    }

    return {
        ok: failures.length === 0,
        failures,
        comparedSegments: pairs.length,
        summary: { medianCentroidOctaves, maxSegmentRmsDb, maxHighBandDelta, levelOffsetDb, trendCorrelation, trendRangeFraction },
        segments,
    };
}
