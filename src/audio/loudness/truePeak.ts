/**
 * True-peak (inter-sample peak) estimation per ITU-R BS.1770-5 Annex 2.
 *
 * A polyphase FIR interpolator raises the effective rate to ≥ 192 kHz before
 * peak detection. Linear interpolation is deliberately *not* used: it
 * underestimates inter-sample peaks on high-frequency content by well over the
 * ±0.1 dBTP tolerance we hold ourselves to.
 *
 * The filter is a windowed-sinc low-pass (Blackman-Harris) split into `factor`
 * phases of `TAPS_PER_PHASE` taps each. All buffers are allocated once at
 * construction — no processing method allocates.
 *
 * The filter is by far the most expensive part of the loudness stage, so the
 * block methods skip it wherever it provably cannot matter. For any window of
 * input samples, the interpolated magnitude is bounded twice over:
 *
 *     |Σ taps·x| ≤ max|x| · Σ|taps|                 (Hölder)
 *     |Σ taps·x| ≤ sqrt(Σ x²) · sqrt(Σ taps²)       (Cauchy-Schwarz)
 *
 * When the smaller of the two is not above the level the caller compares with,
 * running the filter would not change the caller's result (#1817).
 */

/** Taps per polyphase branch. 32 × 4 phases = 128 total taps. */
export const TAPS_PER_PHASE = 32;

/** ITU asks for an effective rate of at least 192 kHz. */
const MIN_EFFECTIVE_RATE = 192000;

/** Oversampling factor for a given sample rate (power of two, ≥ 2). */
export function oversamplingFactorFor(sampleRate: number): number {
    let factor = 2;
    while (sampleRate * factor < MIN_EFFECTIVE_RATE && factor < 8) {
        factor *= 2;
    }
    return factor;
}

/** 4-term Blackman-Harris window value at position `n` of `length`. */
function blackmanHarris(n: number, length: number): number {
    const t = (2 * Math.PI * n) / (length - 1);
    return (
        0.35875 -
        0.48829 * Math.cos(t) +
        0.14128 * Math.cos(2 * t) -
        0.01168 * Math.cos(3 * t)
    );
}

function sinc(x: number): number {
    if (x === 0) return 1;
    const px = Math.PI * x;
    return Math.sin(px) / px;
}

/**
 * Build the polyphase coefficient bank for `factor`× interpolation.
 *
 * Returns `factor` branches of `TAPS_PER_PHASE` coefficients, each branch
 * normalised to unit DC gain so a constant input interpolates to itself.
 */
export function buildPolyphaseCoefficients(factor: number): Float32Array[] {
    const total = TAPS_PER_PHASE * factor;
    const prototype = new Float64Array(total);
    const center = (total - 1) / 2;
    const cutoff = 0.5 / factor; // original Nyquist, normalised to the oversampled rate

    for (let n = 0; n < total; n += 1) {
        prototype[n] = 2 * cutoff * sinc(2 * cutoff * (n - center)) * blackmanHarris(n, total);
    }

    const phases: Float32Array[] = [];
    for (let phase = 0; phase < factor; phase += 1) {
        const branch = new Float64Array(TAPS_PER_PHASE);
        let sum = 0;
        for (let tap = 0; tap < TAPS_PER_PHASE; tap += 1) {
            const value = prototype[tap * factor + phase];
            branch[tap] = value;
            sum += value;
        }
        // Normalising each branch independently removes the zero-stuffing gain
        // loss and keeps a DC signal from reading as a false inter-sample peak.
        const scale = sum !== 0 ? 1 / sum : 1;
        const out = new Float32Array(TAPS_PER_PHASE);
        for (let tap = 0; tap < TAPS_PER_PHASE; tap += 1) {
            out[tap] = branch[tap] * scale;
        }
        phases.push(out);
    }
    return phases;
}

/**
 * Relative headroom on the skip bound. The filter sums 32 double-precision
 * products of single-precision operands, so its result can exceed the exact
 * value by a few parts in 1e15, as can the bound's own arithmetic. 1e-9 covers
 * that a hundred-thousandfold and costs no measurable amount of skipping.
 */
const BOUND_MARGIN = 1 + 1e-9;

/** Largest per-phase Σ|taps| (`l1`) and sqrt(Σ taps²) (`l2`) of a filter bank. */
function phaseNorms(phases: readonly Float32Array[]): { l1: number; l2: number } {
    let l1 = 0;
    let l2Squared = 0;
    for (const branch of phases) {
        let absSum = 0;
        let squareSum = 0;
        for (const tap of branch) {
            absSum += Math.abs(tap);
            squareSum += tap * tap;
        }
        l1 = Math.max(l1, absSum);
        l2Squared = Math.max(l2Squared, squareSum);
    }
    return { l1, l2: Math.sqrt(l2Squared) };
}

/**
 * Single-channel true-peak detector.
 *
 * - `measureBlock` keeps `peak` exact; the meters use it.
 * - `detectBlock` reports per-sample magnitudes above a threshold; the limiter
 *   uses it.
 * - `processSample` always runs the filter. It is the reference the tests hold
 *   the block methods to.
 *
 * All three share one filter state and may be mixed freely.
 *
 * `history` holds the last `TAPS_PER_PHASE` samples twice in a row, so every
 * filter window is contiguous. One pass over the ring is a *revolution*. The
 * skip bound uses the previous revolution plus the current one so far, which
 * always contains the whole filter window. Both statistics restart with each
 * revolution, so no rounding error accumulates.
 */
export class TruePeakDetector {
    readonly factor: number;
    private readonly phases: Float32Array[];
    private readonly history: Float32Array;
    private historyIndex = 0;
    private readonly l1Bound: number;
    private readonly l2Bound: number;
    /** Largest magnitude and energy of the previous and the current revolution. */
    private previousMax = 0;
    private previousEnergy = 0;
    private currentMax = 0;
    private currentEnergy = 0;
    /** Running maximum absolute inter-sample magnitude (linear). */
    peak = 0;

    constructor(sampleRate: number, factor = oversamplingFactorFor(sampleRate)) {
        this.factor = factor;
        this.phases = buildPolyphaseCoefficients(factor);
        this.history = new Float32Array(TAPS_PER_PHASE * 2);
        const { l1, l2 } = phaseNorms(this.phases);
        this.l1Bound = l1 * BOUND_MARGIN;
        this.l2Bound = l2 * BOUND_MARGIN;
    }

    reset(): void {
        this.history.fill(0);
        this.historyIndex = 0;
        this.previousMax = 0;
        this.previousEnergy = 0;
        this.currentMax = 0;
        this.currentEnergy = 0;
        this.peak = 0;
    }

    /** Clear the held peak without disturbing the filter state. */
    resetPeak(): void {
        this.peak = 0;
    }

    /**
     * Push one input sample and return the largest interpolated magnitude it
     * produced, which is also accumulated into `peak`. Non-finite input is
     * treated as silence so a stray NaN cannot latch the meter at +Infinity.
     */
    processSample(sample: number): number {
        const x = sample === sample && sample > -Infinity && sample < Infinity ? sample : 0;

        const h = this.history;
        const w = this.historyIndex;
        h[w] = x;
        h[w + TAPS_PER_PHASE] = x;
        this.noteSample(h[w]);

        const startIdx = w === TAPS_PER_PHASE - 1 ? 0 : w + 1;
        this.historyIndex = startIdx;
        if (startIdx === 0) this.endRevolution();

        let localPeak = 0;
        for (let phase = 0; phase < this.factor; phase += 1) {
            const taps = this.phases[phase];
            let acc = 0;
            let idx = startIdx;
            for (let tap = TAPS_PER_PHASE - 1; tap >= 0; tap -= 1) {
                acc += taps[tap] * h[idx];
                idx += 1;
            }
            const magnitude = acc < 0 ? -acc : acc;
            if (magnitude > localPeak) localPeak = magnitude;
        }

        if (localPeak > this.peak) this.peak = localPeak;
        return localPeak;
    }

    /**
     * Push `frames` samples of `input` starting at `offset`, leaving `peak`
     * exactly where calling `processSample` on each of them would. A missing
     * `input` is silence.
     */
    measureBlock(input: Float32Array | undefined, offset: number, frames: number): void {
        let done = 0;
        while (done < frames) {
            const w = this.historyIndex;
            const count = Math.min(TAPS_PER_PHASE - w, frames - done);
            this.loadRun(input, offset + done, w, count);
            // `peak` only moves in the filter, so a bound at or below it means
            // no sample of this run could have moved it.
            if (!(this.magnitudeBound() <= this.peak)) {
                const runPeak = this.filterRun(w, count, null, 0);
                if (runPeak > this.peak) this.peak = runPeak;
            }
            this.commitRun(w, count);
            done += count;
        }
    }

    /**
     * Push `frames` samples of `input` and write each one's interpolated
     * magnitude to `out[0 … frames - 1]`. Where the magnitude provably cannot
     * exceed `threshold`, 0 may be written instead; every value above
     * `threshold` is exactly what `processSample` returns.
     *
     * Does not touch `peak`, which skipped samples would leave inexact.
     */
    detectBlock(
        input: Float32Array | undefined,
        offset: number,
        frames: number,
        threshold: number,
        out: Float64Array,
    ): void {
        let done = 0;
        while (done < frames) {
            const w = this.historyIndex;
            const count = Math.min(TAPS_PER_PHASE - w, frames - done);
            this.loadRun(input, offset + done, w, count);
            if (this.magnitudeBound() <= threshold) {
                for (let i = done; i < done + count; i += 1) out[i] = 0;
            } else {
                this.filterRun(w, count, out, done);
            }
            this.commitRun(w, count);
            done += count;
        }
    }

    /**
     * Write a run of samples at ring position `w` into the upper half only, so
     * that the lower half still holds the older samples its windows need.
     */
    private loadRun(input: Float32Array | undefined, offset: number, w: number, count: number): void {
        const h = this.history;
        const base = w + TAPS_PER_PHASE;
        let max = this.currentMax;
        let energy = this.currentEnergy;
        for (let i = 0; i < count; i += 1) {
            const raw = input !== undefined ? input[offset + i] : 0;
            const x = raw === raw && raw > -Infinity && raw < Infinity ? raw : 0;
            h[base + i] = x;
            const magnitude = x < 0 ? -x : x;
            if (magnitude > max) max = magnitude;
            energy += x * x;
        }
        this.currentMax = max;
        this.currentEnergy = energy;
    }

    /** Restore the doubled ring after a run and advance past it. */
    private commitRun(w: number, count: number): void {
        const h = this.history;
        const end = w + count;
        for (let i = w; i < end; i += 1) h[i] = h[i + TAPS_PER_PHASE];
        if (end === TAPS_PER_PHASE) {
            this.historyIndex = 0;
            this.endRevolution();
        } else {
            this.historyIndex = end;
        }
    }

    private noteSample(x: number): void {
        const magnitude = x < 0 ? -x : x;
        if (magnitude > this.currentMax) this.currentMax = magnitude;
        this.currentEnergy += x * x;
    }

    private endRevolution(): void {
        this.previousMax = this.currentMax;
        this.previousEnergy = this.currentEnergy;
        this.currentMax = 0;
        this.currentEnergy = 0;
    }

    /** Upper bound on every interpolated magnitude of the loaded run. */
    private magnitudeBound(): number {
        const max = this.previousMax > this.currentMax ? this.previousMax : this.currentMax;
        const byMax = max * this.l1Bound;
        const byEnergy = Math.sqrt(this.previousEnergy + this.currentEnergy) * this.l2Bound;
        return byMax < byEnergy ? byMax : byEnergy;
    }

    /**
     * Run the filter over a loaded run. Returns the largest magnitude and, when
     * `out` is given, writes each sample's magnitude from `outOffset` on.
     *
     * The additions happen in the same order as in `processSample`, which is
     * what makes the results bit-identical.
     */
    private filterRun(w: number, count: number, out: Float64Array | null, outOffset: number): number {
        if (this.factor === 4) return this.filterRun4(w, count, out, outOffset);
        if (this.factor === 8) return this.filterRun8(w, count, out, outOffset);

        const h = this.history;
        let runPeak = 0;
        for (let i = 0; i < count; i += 1) {
            const start = w + i + 1;
            let localPeak = 0;
            for (let phase = 0; phase < this.factor; phase += 1) {
                const taps = this.phases[phase];
                let acc = 0;
                let idx = start;
                for (let tap = TAPS_PER_PHASE - 1; tap >= 0; tap -= 1) acc += taps[tap] * h[idx++];
                const magnitude = acc < 0 ? -acc : acc;
                if (magnitude > localPeak) localPeak = magnitude;
            }
            if (out !== null) out[outOffset + i] = localPeak;
            if (localPeak > runPeak) runPeak = localPeak;
        }
        return runPeak;
    }

    private filterRun4(w: number, count: number, out: Float64Array | null, outOffset: number): number {
        const h = this.history;
        const p = this.phases;
        // Indexed, not destructured: array destructuring goes through an
        // iterator, which may allocate on the audio thread.
        const p0 = p[0];
        const p1 = p[1];
        const p2 = p[2];
        const p3 = p[3];
        let runPeak = 0;
        for (let i = 0; i < count; i += 1) {
            const localPeak = quadPeak(p0, p1, p2, p3, h, w + i + 1);
            if (out !== null) out[outOffset + i] = localPeak;
            if (localPeak > runPeak) runPeak = localPeak;
        }
        return runPeak;
    }

    private filterRun8(w: number, count: number, out: Float64Array | null, outOffset: number): number {
        const h = this.history;
        const p = this.phases;
        const p0 = p[0];
        const p1 = p[1];
        const p2 = p[2];
        const p3 = p[3];
        const p4 = p[4];
        const p5 = p[5];
        const p6 = p[6];
        const p7 = p[7];
        let runPeak = 0;
        for (let i = 0; i < count; i += 1) {
            const start = w + i + 1;
            const low = quadPeak(p0, p1, p2, p3, h, start);
            const high = quadPeak(p4, p5, p6, p7, h, start);
            const localPeak = low > high ? low : high;
            if (out !== null) out[outOffset + i] = localPeak;
            if (localPeak > runPeak) runPeak = localPeak;
        }
        return runPeak;
    }
}

/** Largest magnitude of four filter phases over the window at `h[start…]`. */
function quadPeak(
    p0: Float32Array,
    p1: Float32Array,
    p2: Float32Array,
    p3: Float32Array,
    h: Float32Array,
    start: number,
): number {
    let acc0 = 0;
    let acc1 = 0;
    let acc2 = 0;
    let acc3 = 0;
    let idx = start;
    for (let tap = TAPS_PER_PHASE - 1; tap >= 0; tap -= 1) {
        const hv = h[idx++];
        acc0 += p0[tap] * hv;
        acc1 += p1[tap] * hv;
        acc2 += p2[tap] * hv;
        acc3 += p3[tap] * hv;
    }
    const m0 = acc0 < 0 ? -acc0 : acc0;
    const m1 = acc1 < 0 ? -acc1 : acc1;
    const m2 = acc2 < 0 ? -acc2 : acc2;
    const m3 = acc3 < 0 ? -acc3 : acc3;
    let peak = m0 > m1 ? m0 : m1;
    if (m2 > peak) peak = m2;
    if (m3 > peak) peak = m3;
    return peak;
}

/** Convert a linear magnitude to dB, mapping 0 to -Infinity. */
export function linearToDb(linear: number): number {
    return linear > 0 ? 20 * Math.log10(linear) : -Infinity;
}

/** Convert dB to a linear magnitude. */
export function dbToLinear(db: number): number {
    return Math.pow(10, db / 20);
}

/**
 * Offline true-peak of an interleaved-by-channel buffer, in dBTP.
 * Used by the export path and by the ISP torture tests.
 */
export function measureTruePeakDbtp(
    channels: readonly Float32Array[],
    sampleRate: number,
    factor?: number,
): number {
    let peak = 0;
    for (const channel of channels) {
        const detector = new TruePeakDetector(sampleRate, factor);
        detector.measureBlock(channel, 0, channel.length);
        // Flush the FIR tail so the final samples are fully interpolated.
        detector.measureBlock(undefined, 0, TAPS_PER_PHASE);
        if (detector.peak > peak) peak = detector.peak;
    }
    return linearToDb(peak);
}
