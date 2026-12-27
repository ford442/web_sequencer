import { describe, expect, it } from 'vitest';
import { measureFlashes } from '../../../tests/helpers/flashMeter';

const FPS = 30;
/** 100 pixels for two seconds; `level(second, pixel)` in sRGB 0–255. */
function strobe(level: (t: number, pixel: number) => number): Uint8Array {
  const out = new Uint8Array(2 * FPS * 100 * 4);
  for (let i = 0; i < out.length / 4; i++) out.fill(level(Math.floor(i / 100) / FPS, i % 100), i * 4, i * 4 + 4);
  return out;
}
const square = (hz: number) => (t: number) => (t * hz + 0.5) % 1 > 0.5;

describe('the flash meter the STAGE spec trusts', () => {
  it('counts the flashes of a strobe', () => {
    expect(measureFlashes(strobe((t) => (square(3)(t) ? 255 : 0)), 100, FPS).worst).toBe(3);
    expect(measureFlashes(strobe((t) => (square(5)(t) ? 255 : 0)), 100, FPS).worst).toBe(5);
    expect(measureFlashes(strobe((t) => (square(5)(t) ? 170 : 120)), 100, FPS).worst).toBe(5);
  });

  it('ignores small changes, small areas and a steady picture', () => {
    expect(measureFlashes(strobe((t) => (square(5)(t) ? 130 : 120)), 100, FPS).worst).toBe(0);
    expect(measureFlashes(strobe((t, p) => (p < 20 && square(5)(t) ? 255 : 0)), 100, FPS).worst).toBe(0);
    expect(measureFlashes(strobe(() => 200), 100, FPS)).toEqual({ worst: 0, swing: 0 });
  });
});
