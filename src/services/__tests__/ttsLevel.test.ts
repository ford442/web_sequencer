import { describe, expect, it } from 'vitest';
import {
  TTS_MAX_GAIN,
  TTS_PEAK_CEILING,
  TTS_TARGET_RMS,
  measureTtsLevel,
  normalizeTtsLevel,
  ttsCompensationGain,
} from '../ttsLevel';

const SR = 44100;
const db = (v: number) => 20 * Math.log10(v);

/** Speech-like test signal: `voiced` seconds of a sine at `amp`, padded with silence. */
function phrase(amp: number, voiced = 1, pad = 0.5, spike = 0): Float32Array {
  const n = Math.round((voiced + 2 * pad) * SR);
  const out = new Float32Array(n);
  const start = Math.round(pad * SR);
  const end = start + Math.round(voiced * SR);
  for (let i = start; i < end; i++) out[i] = amp * Math.sin((2 * Math.PI * 220 * i) / SR);
  if (spike) out[start + 100] = spike;
  return out;
}

describe('measureTtsLevel', () => {
  it('measures voiced RMS without the silence padding', () => {
    const { peak, activeRms } = measureTtsLevel(phrase(0.2, 1, 1), SR);
    expect(peak).toBeCloseTo(0.2, 3);
    expect(activeRms).toBeCloseTo(0.2 / Math.SQRT2, 2);
  });

  it('reports zero for silence', () => {
    expect(measureTtsLevel(new Float32Array(SR), SR)).toEqual({ peak: 0, activeRms: 0 });
  });
});

describe('normalizeTtsLevel', () => {
  it('lifts a typical raw Supertonic level (peak ≈ -14 dBFS) onto the RMS target', () => {
    // Raw F1 renders: peak ~0.19, voiced RMS ~0.045 (crest ~12 dB).
    const raw = phrase(0.064, 1, 0.5, 0.19);
    const { samples, gain } = normalizeTtsLevel(raw, SR);
    const after = measureTtsLevel(samples, SR);
    expect(db(gain)).toBeGreaterThan(9);
    expect(db(after.activeRms)).toBeCloseTo(db(TTS_TARGET_RMS), 0);
    expect(after.peak).toBeLessThanOrEqual(TTS_PEAK_CEILING + 1e-6);
  });

  it('stops at the peak ceiling for high-crest phrases (no clipping)', () => {
    const raw = phrase(0.01, 1, 0.5, 0.36);
    const { samples, gain } = normalizeTtsLevel(raw, SR);
    expect(gain).toBeCloseTo(TTS_PEAK_CEILING / 0.36, 4);
    expect(measureTtsLevel(samples, SR).peak).toBeCloseTo(TTS_PEAK_CEILING, 4);
  });

  it('caps the boost on very quiet renders', () => {
    expect(ttsCompensationGain({ peak: 0.01, activeRms: 0.002 })).toBe(TTS_MAX_GAIN);
  });

  it('leaves near-silent renders alone', () => {
    const raw = phrase(0.0002);
    const { samples, gain } = normalizeTtsLevel(raw, SR);
    expect(gain).toBe(1);
    expect(samples).toEqual(raw);
  });

  it('turns hot renders down to the target and returns a new array', () => {
    const raw = phrase(0.8);
    const { samples, gain } = normalizeTtsLevel(raw, SR);
    expect(gain).toBeLessThan(1);
    expect(samples).not.toBe(raw);
    expect(raw[Math.round(0.6 * SR)]).not.toBe(samples[Math.round(0.6 * SR)]);
  });
});

describe('mix balance at the acceptance settings', () => {
  // 303 reference peak 0.822 at LEVEL 1.0 (docs/audio-engine/303-voices.md);
  // the drumkit kick at volume 1 / velocity 1 is a unit-amplitude sine.
  const synthPeakAt085 = 0.822 * 0.85;
  const kickPeak = 1.0;

  it('puts a TTS bank at volume 0.9 within a few dB of a 303 at 0.85 and a kick', () => {
    for (const [amp, spike] of [[0.064, 0.19], [0.04, 0.36], [0.07, 0.3]] as const) {
      const { samples } = normalizeTtsLevel(phrase(amp, 1, 0.5, spike), SR);
      const ttsPeak = measureTtsLevel(samples, SR).peak * 0.9;
      expect(Math.abs(db(ttsPeak) - db(synthPeakAt085))).toBeLessThan(4);
      expect(db(kickPeak) - db(ttsPeak)).toBeLessThan(6);
      expect(ttsPeak).toBeLessThan(1);
    }
  });
});
