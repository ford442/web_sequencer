/**
 * The block detector skips the interpolation filter where a bound proves it
 * cannot matter (#1817). A wrong bound would ship clipped masters, so every
 * reading here must be *identical* to the always-filtering `processSample`,
 * not merely close.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { repoRoot } from '@/test/helpers/requireRepoArtifacts';
import { TruePeakLimiter } from '../limiter';
import { LoudnessMeter } from '../loudnessMeter';
import { TAPS_PER_PHASE, TruePeakDetector, buildPolyphaseCoefficients, dbToLinear } from '../truePeak';

const FRAMES = 6000;
const RATES = [44100, 48000, 96000];
const FACTORS = [2, 4, 8];

function fill(f: (i: number) => number, frames = FRAMES): Float32Array {
    return Float32Array.from({ length: frames }, (_, i) => f(i));
}

/** Deterministic white noise in [-1, 1). */
function noise(seed: number): () => number {
    let state = seed;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 2147483648 - 1;
    };
}

/** 16-bit mono PCM of the committed 303 baselines. */
function readBaselineWav(path: string): Float32Array {
    const bytes = readFileSync(path);
    let offset = 12;
    while (bytes.toString('ascii', offset, offset + 4) !== 'data') {
        offset += 8 + bytes.readUInt32LE(offset + 4);
    }
    const frames = bytes.readUInt32LE(offset + 4) >> 1;
    return fill((i) => bytes.readInt16LE(offset + 8 + i * 2) / 32768, frames);
}

/** The committed 303 renders layered over a kick, normalised to `level`. */
function acidMix(level: number): Float32Array {
    const dir = join(repoRoot(), 'docs/audio-engine/303-baseline');
    const voices = readdirSync(dir)
        .filter((name) => name.endsWith('.wav'))
        .map((name) => readBaselineWav(join(dir, name)));
    expect(voices.length).toBeGreaterThan(3);
    const mix = fill((i) => {
        const beat = i % 11025;
        let sum = Math.sin(beat / 140 + 20 * Math.exp(-beat / 400)) * Math.exp(-beat / 3000);
        voices.forEach((voice, v) => { sum += voice[(i + v * 5000) % voice.length]; });
        return sum;
    }, 44100);
    const peak = mix.reduce((max, x) => Math.max(max, Math.abs(x)), 0);
    return mix.map((x) => (x / peak) * level);
}

const white = noise(1);
const wobble = noise(2);
const dirt = noise(3);

const SIGNALS: Record<string, Float32Array> = {
    silence: fill(() => 0),
    noise: fill(() => white()),
    'noise with moving level': fill((i) => (wobble() * (i % 900)) / 900),
    'full-scale square': fill((i) => (i % 100 < 50 ? 1 : -1)),
    'inter-sample peak at fs/4': fill((i) => Math.sin((Math.PI / 2) * i + Math.PI / 4)),
    'inter-sample peak near Nyquist': fill((i) => Math.sin(0.9 * Math.PI * i)),
    'lone impulses': fill((i) => (i % 531 === 0 ? 1 - i / FRAMES : 0)),
    'alternating sign bursts': fill((i) => (i % 64 < 16 ? 1 : i % 64 < 32 ? -1 : 0) * (i % 2 ? 1 : -1)),
    'NaN and Infinity': fill((i) => (i % 97 === 0 ? NaN : i % 89 === 0 ? Infinity : i % 83 === 0 ? -Infinity : dirt() * 0.8)),
    'float extremes': fill((i) => (i % 2003 === 0 ? 3e38 : 1e-42 * i)),
    'acid mix': acidMix(0.5),
    'loud acid mix': acidMix(1.8),
};

/** A detector whose block methods run the filter for every single sample. */
class ReferenceDetector extends TruePeakDetector {
    override measureBlock(input: Float32Array | undefined, offset: number, frames: number): void {
        for (let i = 0; i < frames; i += 1) this.processSample(input ? input[offset + i] : 0);
    }

    override detectBlock(
        input: Float32Array | undefined,
        offset: number,
        frames: number,
        _threshold: number,
        out: Float64Array,
    ): void {
        for (let i = 0; i < frames; i += 1) out[i] = this.processSample(input ? input[offset + i] : 0);
    }
}

function installReferenceDetectors(
    target: TruePeakLimiter | LoudnessMeter,
    key: 'detectors' | 'truePeakDetectors',
): void {
    const detectors = (target as unknown as Record<string, TruePeakDetector[]>)[key];
    detectors.forEach((detector, ch) => {
        detectors[ch] = new ReferenceDetector(target.sampleRate, detector.factor);
    });
}

/**
 * Silence with one filter window of input that meets the given bound with
 * equality at interpolated magnitude `level`: the taps' signs for the L1
 * bound, the taps themselves for the L2 bound.
 */
function matchedBurst(factor: number, norm: 'L1' | 'L2', level: number): Float32Array {
    const size = (branch: Float32Array) =>
        branch.reduce((sum, tap) => sum + (norm === 'L1' ? Math.abs(tap) : tap * tap), 0);
    const taps = buildPolyphaseCoefficients(factor).reduce((a, b) => (size(b) > size(a) ? b : a));
    const burst = new Float32Array(TAPS_PER_PHASE * 3);
    // Aligned with the ring, so that the bound sees this window and nothing else.
    taps.forEach((tap, i) => {
        const x = norm === 'L1' ? Math.sign(tap) : tap;
        burst[2 * TAPS_PER_PHASE - 1 - i] = (x * level) / size(taps);
    });
    return burst;
}

function peakOf(signal: Float32Array, factor: number): number {
    const detector = new TruePeakDetector(48000, factor);
    for (const x of signal) detector.processSample(x);
    return detector.peak;
}

/** Block sizes that keep, break and straddle the 32-sample ring. */
const BLOCK_SIZES = [128, 32, 1, 45, 300];

describe.each(Object.entries(SIGNALS))('skip bound: %s', (_name, signal) => {
    it('measureBlock holds the same peak as processSample after every block', () => {
        for (const rate of RATES) {
            for (const factor of FACTORS) {
                for (const size of BLOCK_SIZES) {
                    const reference = new TruePeakDetector(rate, factor);
                    const block = new TruePeakDetector(rate, factor);
                    let mismatches = 0;
                    for (let at = 0; at < signal.length; at += size) {
                        const count = Math.min(size, signal.length - at);
                        for (let i = 0; i < count; i += 1) reference.processSample(signal[at + i]);
                        block.measureBlock(signal, at, count);
                        if (!Object.is(block.peak, reference.peak)) mismatches += 1;
                    }
                    expect(mismatches, `${rate} Hz, ${factor}×, blocks of ${size}`).toBe(0);
                }
            }
        }
    });

    it('detectBlock is exact above the threshold and never reports more below it', () => {
        for (const factor of FACTORS) {
            for (const threshold of [0.05, 0.5, 0.85]) {
                const reference = new TruePeakDetector(48000, factor);
                const block = new TruePeakDetector(48000, factor);
                const out = new Float64Array(45);
                let mismatches = 0;
                for (let at = 0; at < signal.length; at += 45) {
                    const count = Math.min(45, signal.length - at);
                    block.detectBlock(signal, at, count, threshold, out);
                    for (let i = 0; i < count; i += 1) {
                        const expected = reference.processSample(signal[at + i]);
                        const ok = Object.is(out[i], expected) || (out[i] === 0 && expected <= threshold);
                        if (!ok) mismatches += 1;
                    }
                }
                expect(mismatches, `${factor}×, threshold ${threshold}`).toBe(0);
            }
        }
    });

    it('limits to the same samples and stats as an always-filtering limiter', () => {
        for (const rate of RATES) {
            for (const detectOversample of [4, 8]) {
                for (const channels of [[signal], [signal, signal.map((x) => x * 0.6)]]) {
                    const settings = { detectOversample };
                    const limiter = new TruePeakLimiter(rate, channels.length, settings);
                    const reference = new TruePeakLimiter(rate, channels.length, settings);
                    installReferenceDetectors(reference, 'detectors');

                    // In place, as the offline path may do.
                    const actual = channels.map((channel) => channel.slice());
                    const expected = channels.map((channel) => channel.slice());
                    for (let at = 0; at < signal.length; at += 300) {
                        const end = Math.min(at + 300, signal.length);
                        const a = actual.map((channel) => channel.subarray(at, end));
                        const e = expected.map((channel) => channel.subarray(at, end));
                        limiter.process(a, a, end - at);
                        reference.process(e, e, end - at);
                    }
                    const label = `${rate} Hz, ${detectOversample}×, ${channels.length} ch`;
                    actual.forEach((channel, ch) => {
                        const firstDiff = channel.findIndex((x, i) => !Object.is(x, expected[ch][i]));
                        expect(firstDiff, label).toBe(-1);
                    });
                    expect(limiter.takeStats(), label).toEqual(reference.takeStats());
                }
            }
        }
    });

    it('keeps the live reading right when the held peak is reset mid-stream', () => {
        const options = { sampleRate: 48000, channelCount: 1 };
        const meter = new LoudnessMeter(options);
        const reference = new LoudnessMeter(options);
        installReferenceDetectors(reference, 'truePeakDetectors');
        let mismatches = 0;
        for (let at = 0, block = 0; at < signal.length; at += 128, block += 1) {
            const view = [signal.subarray(at, at + 128)];
            // A drop to silence right after a reset is the case where the
            // samples before the reset still ring in the filter.
            if (block % 7 === 6) {
                meter.resetPeaks();
                reference.resetPeaks();
                view[0] = new Float32Array(view[0].length);
            }
            meter.process(view, view[0].length);
            reference.process(view, view[0].length);
            if (!Object.is(meter.truePeakDb, reference.truePeakDb)) mismatches += 1;
        }
        expect(mismatches).toBe(0);
    });
});

describe('skip bound: mechanics', () => {
    it('really skips quiet material, so the comparisons above mean something', () => {
        const detector = new TruePeakDetector(48000, 8);
        const internals = detector as unknown as { filterRun(...args: unknown[]): number };
        const filterRun = internals.filterRun.bind(detector);
        let runs = 0;
        internals.filterRun = (...args) => {
            runs += 1;
            return filterRun(...args);
        };
        const quiet = fill((i) => 0.1 * Math.sin(i / 5));
        const out = new Float64Array(FRAMES);
        detector.detectBlock(quiet, 0, FRAMES, 0.85, out);
        expect(runs).toBe(0);
        detector.detectBlock(SIGNALS.noise, 0, FRAMES, 0.85, out);
        expect(runs).toBeGreaterThan(100);
    });

    it('lets block and per-sample calls share one filter state', () => {
        const mixed = new TruePeakDetector(48000, 4);
        const reference = new TruePeakDetector(48000, 4);
        const signal = SIGNALS['noise with moving level'];
        let at = 0;
        for (let step = 0; at < signal.length; step += 1) {
            const count = Math.min((step * 13) % 50, signal.length - at);
            if (step % 2 === 0) mixed.measureBlock(signal, at, count);
            else for (let i = 0; i < count; i += 1) mixed.processSample(signal[at + i]);
            for (let i = 0; i < count; i += 1) reference.processSample(signal[at + i]);
            at += count;
            expect(mixed.peak).toBe(reference.peak);
        }
    });

    // Everyday signals sit far below the bounds, so only an input matched to
    // the filter shows whether a bound is even slightly too small.
    describe.each(FACTORS)('matched to the %i× filter', (factor) => {
        for (const norm of ['L1', 'L2'] as const) {
            it(`runs the filter just above the ${norm} bound and skips just below it`, () => {
                const burst = matchedBurst(factor, norm, 0.8);
                const peak = peakOf(burst, factor);
                expect(peak).toBeCloseTo(0.8, 5);

                const out = new Float64Array(burst.length);
                const detect = (threshold: number) => {
                    new TruePeakDetector(48000, factor).detectBlock(burst, 0, burst.length, threshold, out);
                    return Math.max(...out);
                };
                expect(detect(peak * 0.999)).toBe(peak);
                expect(detect(peak * 1.001)).toBe(0);

                const meter = new TruePeakDetector(48000, factor);
                meter.peak = peak * 0.999;
                meter.measureBlock(burst, 0, burst.length);
                expect(meter.peak).toBe(peak);
            });
        }
    });

    it('skips by the gain target, not by the ceiling', () => {
        // -1.2 dBTP is under the -1 dBTP ceiling but over the -1.4 dBTP gain
        // target, so it has to be reduced although it never reaches the ceiling.
        const burst = matchedBurst(8, 'L1', dbToLinear(-1.2));
        const limiter = new TruePeakLimiter(48000, 1, { detectOversample: 8, ceilingDbtp: -1 });
        limiter.process([burst], [new Float32Array(burst.length)], burst.length);
        expect(limiter.takeStats().gainReductionDb).toBeLessThan(0);
    });
});
