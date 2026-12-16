/**
 * Live-vs-export timbre check (`ai-song:render --compare-live`), on a synthetic
 * 303-style line driven by the rave sketch fixture: saw notes on its steps
 * through a resonant low-pass whose cutoff follows its automation lane.
 */
import { describe, expect, it } from 'vitest';
import rave from '../../../test-fixtures/ai-song/rave-303-sketch.json';
import { compareTimbre, profileLiveCapture, profileTimbre } from '../timbreCompare';
import { firstOnsetSeconds } from '../audioMetrics';

const SR = 44100;
const STEP = 15 / rave.globals.tempo;
const STEPS = 32;
const NOTE_INDEX: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function midi(name: string): number {
    const m = /^([A-G])(b|#)?(-?\d)$/.exec(name)!;
    return 12 * (Number(m[3]) + 1) + NOTE_INDEX[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);
}

interface RenderOptions {
    /** Cutoff in Hz at a step (fractional). */
    cutoff: (step: number) => number;
    gain?: number;
    leadSilenceSeconds?: number;
    decaySeconds?: number;
}

/** A 303-ish render of the fixture's synthA line. */
function render303({ cutoff, gain = 0.5, leadSilenceSeconds = 0, decaySeconds = 0.25 }: RenderOptions): Float32Array[] {
    const lead = Math.round(leadSilenceSeconds * SR);
    const out = new Float32Array(lead + Math.round(STEPS * STEP * SR) + SR / 4);
    const notes = rave.tracks.synthA.notes;
    let phase = 0;
    let low = 0;
    let band = 0;
    for (let i = 0; i < out.length - lead; i++) {
        const t = i / SR;
        const step = t / STEP;
        const current = [...notes].reverse().find((n) => n.step <= step);
        if (!current || step >= STEPS) continue;
        const age = t - current.step * STEP;
        const env = Math.exp(-age / decaySeconds) * (current.accent ? 1 : 0.7);
        phase = (phase + 440 * 2 ** ((midi(current.note) - 69) / 12) / SR) % 1;
        const saw = 2 * phase - 1;
        // Chamberlin SVF low-pass, Q ≈ 3.
        const f = 2 * Math.sin((Math.PI * Math.min(cutoff(step), SR / 6)) / SR);
        low += f * band;
        const high = saw - low - band / 3;
        band += f * high;
        out[lead + i] = gain * env * low;
    }
    return [out];
}

/** The fixture's cutoff lane (0–127 per step), mapped exponentially to 150 Hz – 6 kHz. */
const lane = rave.automation[0].steps;
const sweep = (step: number) => {
    const i = Math.min(STEPS - 1, Math.floor(step));
    const next = lane[Math.min(STEPS - 1, i + 1)];
    const v = lane[i] + (next - lane[i]) * (step - i);
    return 150 * 40 ** (v / 127);
};

const profile = (channels: Float32Array[]) => profileTimbre(channels, SR, { stepSeconds: STEP, maxSteps: STEPS });

describe('timbre compare — rave 303 sketch', () => {
    const live = render303({ cutoff: sweep });
    const liveProfile = profile(live);

    it('profiles a beat per segment and follows the sweep up then down', () => {
        expect(liveProfile.segments).toHaveLength(8);
        const c = liveProfile.segments.map((s) => s.centroidHz!);
        expect(c[3]).toBeGreaterThan(c[0] * 1.5);
        expect(c[3]).toBeGreaterThan(c[7] * 1.5);
    });

    it('passes an export that matches the live voice (level and start offset aside)', () => {
        const exported = render303({ cutoff: sweep, gain: 0.25 });
        const delayedLive = render303({ cutoff: sweep, leadSilenceSeconds: 0.37 });
        const aligned = profileLiveCapture(delayedLive, SR, {
            stepSeconds: STEP,
            maxSteps: STEPS,
            referenceOnsetSeconds: firstOnsetSeconds(exported, SR)!,
        })!;
        const result = compareTimbre(aligned, profile(exported));
        expect(result.failures).toEqual([]);
        expect(result.summary.levelOffsetDb).toBeCloseTo(-6, 0);
        expect(result.summary.trendCorrelation).toBeGreaterThan(0.9);
    });

    it('flags an export whose cutoff automation was not rendered', () => {
        const flat = render303({ cutoff: () => sweep(0) });
        const result = compareTimbre(liveProfile, profile(flat));
        expect(result.ok).toBe(false);
        expect(result.failures.join('\n')).toMatch(/automation/);
    });

    it('flags an export that is far brighter than the live voice', () => {
        const bright = render303({ cutoff: (s) => sweep(s) * 8 });
        const result = compareTimbre(liveProfile, profile(bright));
        expect(result.ok).toBe(false);
        expect(result.failures.join('\n')).toMatch(/timbre|filter/);
    });

    it('flags an export with a different envelope', () => {
        const droning = render303({ cutoff: sweep, decaySeconds: 5 });
        const gated = render303({ cutoff: sweep, decaySeconds: 0.02 });
        const result = compareTimbre(profile(droning), profile(gated));
        expect(result.ok).toBe(false);
    });

    it('flags an export that is silent where the live voice plays', () => {
        const result = compareTimbre(liveProfile, profile([new Float32Array(live[0].length)]));
        expect(result.ok).toBe(false);
        expect(result.failures[0]).toMatch(/audible/);
    });
});
