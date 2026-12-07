import { describe, expect, it } from 'vitest';
import { analyzeLoudness } from '../../audio/loudness/offline';
import { DEFAULT_LIMITER_SETTINGS } from '../../audio/loudness/types';
import {
    MASTER_EXPORT_CEILING_DBTP,
    describeDryFallback,
    enforceMasterCeiling,
    formatTruePeak,
    isDualMono,
    lsbOf,
    measureMasterPeak,
    resolveExportLimiter,
    sumToMono,
    type MasterStemReport,
} from '../stemMasterGuard';

const SAMPLE_RATE = 44100;

/** Dual-mono tone at fs/4 with a 45° phase: every sample is 0.707·amp, the true peak is `amp`. */
function interSampleTone(amp: number, seconds = 1): Float32Array[] {
    const frames = Math.round(SAMPLE_RATE * seconds);
    const channel = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) channel[i] = amp * Math.sin((Math.PI / 2) * i + Math.PI / 4);
    return [channel, Float32Array.from(channel)];
}

/** Short, loud bursts on a quiet bed — the shape of the clipped guide notes. */
function burstySum(): Float32Array[] {
    const frames = SAMPLE_RATE * 2;
    const channel = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) {
        const inBurst = i % 11025 < 400;
        const amp = inBurst ? 1.9 : 0.35;
        channel[i] = amp * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE);
    }
    return [channel, Float32Array.from(channel)];
}

const ceilingLimiter = () => resolveExportLimiter(undefined, { ...DEFAULT_LIMITER_SETTINGS });

/** An independent, stricter reading than the one the guard takes (8×). */
const strictTruePeak = (channels: Float32Array[]) => analyzeLoudness(channels, SAMPLE_RATE, 16).truePeak;

describe('resolveExportLimiter', () => {
    it('is always on, never monitor-only, and never above −1 dBTP', () => {
        const bypassed = resolveExportLimiter(undefined, {
            ...DEFAULT_LIMITER_SETTINGS,
            enabled: false,
            monitorOnly: true,
            ceilingDbtp: -0.1,
        });
        expect(bypassed).toMatchObject({
            enabled: true,
            monitorOnly: false,
            ceilingDbtp: MASTER_EXPORT_CEILING_DBTP,
        });
    });

    it('keeps a lower saved ceiling and honours an explicit one', () => {
        const saved = { ...DEFAULT_LIMITER_SETTINGS, ceilingDbtp: -3 };
        expect(resolveExportLimiter(undefined, saved).ceilingDbtp).toBe(-3);
        expect(resolveExportLimiter(-2, saved).ceilingDbtp).toBe(-2);
    });
});

describe('enforceMasterCeiling', () => {
    it('brings a hard-clipping sum under −1 dBTP, measured on the samples it leaves', () => {
        const channels = burstySum();
        const before = measureMasterPeak(channels, SAMPLE_RATE);
        expect(before.truePeakDbtp).toBeGreaterThan(5);
        expect(before.clippedSamples).toBeGreaterThan(0);

        const result = enforceMasterCeiling(channels, SAMPLE_RATE, {
            limiter: ceilingLimiter(),
            alreadyLimited: false,
        });

        expect(result.action).toMatch(/limited/);
        expect(result.after.truePeakDbtp).toBeLessThanOrEqual(-1 + 0.005);
        expect(result.after.clippedSamples).toBe(0);
        expect(strictTruePeak(channels)).toBeLessThanOrEqual(-0.95);
    });

    it('catches an inter-sample peak a sample-peak limiter would let through', () => {
        const channels = interSampleTone(1.5);
        const result = enforceMasterCeiling(channels, SAMPLE_RATE, {
            limiter: ceilingLimiter(),
            alreadyLimited: false,
        });
        expect(result.after.truePeakDbtp).toBeLessThanOrEqual(-1 + 0.005);
        expect(strictTruePeak(channels)).toBeLessThanOrEqual(-0.95);
    });

    it('trims a master the graph limited but left over the ceiling, without limiting twice', () => {
        const channels = interSampleTone(1.0);
        const result = enforceMasterCeiling(channels, SAMPLE_RATE, {
            limiter: ceilingLimiter(),
            alreadyLimited: true,
        });
        expect(result.action).toBe('trimmed');
        expect(result.after.truePeakDbtp).toBeLessThanOrEqual(-1 + 0.005);
    });

    it('leaves a master that already holds the ceiling untouched', () => {
        const channels = interSampleTone(0.5);
        const copy = channels.map((c) => Float32Array.from(c));
        const result = enforceMasterCeiling(channels, SAMPLE_RATE, {
            limiter: ceilingLimiter(),
            alreadyLimited: false,
        });
        expect(result.action).toBe('held');
        expect(channels[0]).toEqual(copy[0]);
        expect(channels[1]).toEqual(copy[1]);
    });

    it('reads silence as held, not as a failure', () => {
        const silence = [new Float32Array(1024), new Float32Array(1024)];
        const result = enforceMasterCeiling(silence, SAMPLE_RATE, {
            limiter: ceilingLimiter(),
            alreadyLimited: false,
        });
        expect(result.action).toBe('held');
        expect(result.after.truePeakDbtp).toBe(-Infinity);
    });
});

describe('dual-mono detection', () => {
    const pair = (offset: number): Float32Array[] => {
        const left = Float32Array.from({ length: 64 }, (_, i) => Math.sin(i / 5) * 0.5);
        const right = Float32Array.from(left, (v, i) => (i % 2 === 0 ? v + offset : v));
        return [left, right];
    };

    it('treats a one-LSB difference as mono at the chosen depth', () => {
        expect(isDualMono(pair(lsbOf(16)), 16)).toBe(true);
        expect(isDualMono(pair(lsbOf(24)), 24)).toBe(true);
    });

    it('keeps a pair that differs by more than one LSB stereo', () => {
        expect(isDualMono(pair(lsbOf(16) * 2), 16)).toBe(false);
        // One 16-bit LSB is far more than one 24-bit LSB.
        expect(isDualMono(pair(lsbOf(16)), 24)).toBe(false);
    });

    it('is not mono unless there are exactly two channels', () => {
        expect(isDualMono([new Float32Array(8)], 16)).toBe(false);
    });

    it('sums to a mono channel no louder than the louder side', () => {
        const [left, right] = pair(lsbOf(16));
        const mono = sumToMono([left, right]);
        for (let i = 0; i < mono.length; i += 1) {
            expect(Math.abs(mono[i])).toBeLessThanOrEqual(Math.max(Math.abs(left[i]), Math.abs(right[i])) + 1e-9);
        }
    });
});

describe('describeDryFallback', () => {
    const master = (over: Partial<MasterStemReport> = {}): MasterStemReport => ({
        channels: 1,
        dualMono: true,
        ceilingDbtp: -1,
        ceilingAction: 'limited',
        incoming: { truePeakDbtp: 2.34, samplePeakDb: 0.9, clippedSamples: 1234 },
        encoded: { truePeakDbtp: -1.02, samplePeakDb: -1.1, clippedSamples: 0 },
        ...over,
    });

    it('names the failure, the dry sum, and both measured true peaks', () => {
        const text = describeDryFallback('no OfflineAudioContext', master());
        expect(text).toContain('no OfflineAudioContext');
        expect(text).toContain('dry sum');
        expect(text).toContain('+2.3 dBTP');
        expect(text).toContain('1,234 samples');
        expect(text).toContain('−1.0 dBTP');
        expect(text).toContain('mono');
    });

    it('says so when the file is not limited at all', () => {
        const text = describeDryFallback('x', master({ ceilingDbtp: null, ceilingAction: 'unlimited' }));
        expect(text).toContain('unlimited');
    });
});

describe('formatTruePeak', () => {
    it('signs positive and negative peaks and handles silence', () => {
        expect(formatTruePeak(0.04)).toBe('0.0 dBTP');
        expect(formatTruePeak(3.21)).toBe('+3.2 dBTP');
        expect(formatTruePeak(-1)).toBe('−1.0 dBTP');
        expect(formatTruePeak(-Infinity)).toBe('−∞ dBTP');
    });
});
