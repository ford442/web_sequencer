import { describe, expect, it } from 'vitest';
import { masterDelay } from '../export/masterDelay';

const kick = Float32Array.from({ length: 96000 }, (_, i) => Math.sin(i * i * 1e-6 + (i % 24000) * 0.02) * Math.exp(-(i % 24000) / 4000));
const late = (by: number, gain = 0.8) => Float32Array.from(kick, (_, i) => Math.tanh(gain * (kick[i - by] ?? 0) * 1.5));

describe('masterDelay', () => {
  it.each([0, 1, 568, 2048])('finds %i samples', (by) => expect(masterDelay(kick, late(by))).toBe(by));

  it('assumes nothing about silence or something else entirely', () => {
    expect(masterDelay(new Float32Array(9600), kick)).toBe(0);
    let seed = 1;
    const noise = Float32Array.from(kick, () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5);
    expect(masterDelay(kick, noise)).toBe(0);
  });
});
