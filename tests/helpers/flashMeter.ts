const LINEAR = Array.from({ length: 256 }, (_, v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));

export interface FlashReport {
  /** Most flashes in any one second. */
  worst: number;
  /** Largest swing of the whole picture's mean relative luminance, to show that something was measured. */
  swing: number;
}

/**
 * Flashes by WCAG 2.3.1's definition: a pair of opposing changes in relative
 * luminance of 0.1 or more whose darker side is below 0.8, over a quarter of
 * the picture at about the same time. `rgba` holds the frames one after another.
 */
export function measureFlashes(rgba: Uint8Array, pixels: number, fps: number): FlashReport {
  const frames = rgba.length / 4 / pixels;
  // Per pixel: the last extreme of its brightness, and which way it was going.
  const extreme = new Float32Array(pixels);
  const way = new Int8Array(pixels);
  const means: number[] = [];
  const changes: [up: number, down: number][] = [];
  for (let frame = 0; frame < frames; frame++) {
    let up = 0;
    let down = 0;
    let sum = 0;
    for (let p = 0; p < pixels; p++) {
      const at = (frame * pixels + p) * 4;
      const l = 0.2126 * LINEAR[rgba[at]] + 0.7152 * LINEAR[rgba[at + 1]] + 0.0722 * LINEAR[rgba[at + 2]];
      sum += l;
      if (frame === 0) extreme[p] = l;
      const change = l - extreme[p];
      if (Math.sign(change) === way[p]) extreme[p] = l;
      else if (Math.abs(change) >= 0.1 && Math.min(l, extreme[p]) < 0.8) {
        way[p] = Math.sign(change);
        extreme[p] = l;
        if (change > 0) up++;
        else down++;
      }
    }
    means.push(sum / pixels);
    changes.push([up / pixels, down / pixels]);
  }
  // Changes within a tenth of a second read as one.
  const span = Math.max(1, Math.round(fps / 10));
  const flashes: number[] = [];
  let bright = false;
  for (let i = 0; i < frames; i++) {
    const near = changes.slice(i, i + span);
    if (!bright && near.reduce((sum, c) => sum + c[0], 0) >= 0.25) bright = true;
    else if (bright && near.reduce((sum, c) => sum + c[1], 0) >= 0.25) {
      bright = false;
      flashes.push(i);
    }
  }
  return {
    worst: Math.max(0, ...flashes.map((from) => flashes.filter((f) => f >= from && f < from + fps).length)),
    swing: Math.max(...means) - Math.min(...means),
  };
}
