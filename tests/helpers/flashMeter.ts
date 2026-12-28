const LINEAR = Array.from({ length: 256 }, (_, v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));

/** Relative luminance of every pixel of 8-bit sRGB frames, as `__HYPHON_STAGE__.frames` gives them. */
function sdrLuminance(rgba: Uint8Array): Float32Array {
  return Float32Array.from({ length: rgba.length / 4 }, (_, p) =>
    0.2126 * LINEAR[rgba[p * 4]] + 0.7152 * LINEAR[rgba[p * 4 + 1]] + 0.0722 * LINEAR[rgba[p * 4 + 2]]);
}

/** Linear light of a half float holding an extended-range sRGB-encoded value. */
function linearHalf(bits: number): number {
  const exponent = (bits >> 10) & 31;
  const value = (exponent === 0 ? (bits & 1023) / 1024 * 2 ** -14 : (1 + (bits & 1023) / 1024) * 2 ** (exponent - 15)) * (bits & 0x8000 ? -1 : 1);
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** Linear display-p3 channels of HDR frames, four a pixel. 1 is SDR white. */
export function hdrLight(bytes: Uint8Array): Float32Array {
  const halves = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Float32Array.from({ length: bytes.byteLength / 2 }, (_, i) => linearHalf(halves.getUint16(i * 2, true)));
}

export function p3Luminance(light: Float32Array): Float32Array {
  return Float32Array.from({ length: light.length / 4 }, (_, p) => 0.2290 * light[p * 4] + 0.6917 * light[p * 4 + 1] + 0.0793 * light[p * 4 + 2]);
}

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
  return measureLuminanceFlashes(sdrLuminance(rgba), pixels, fps);
}

/**
 * The same from relative luminance, where 1 is SDR white.
 * WCAG stops at SDR white. With `hdr`, a change whose darker side is 0.8 or more
 * counts too when its contrast (difference over sum) is 1/17 or more, which is
 * how ITU-R BT.1702 treats bright pictures.
 */
export function measureLuminanceFlashes(luminance: Float32Array, pixels: number, fps: number, hdr = false): FlashReport {
  const frames = luminance.length / pixels;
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
      const l = luminance[frame * pixels + p];
      sum += l;
      if (frame === 0) extreme[p] = l;
      const change = l - extreme[p];
      if (Math.sign(change) === way[p]) extreme[p] = l;
      else if (Math.abs(change) >= 0.1 && (Math.min(l, extreme[p]) < 0.8 || (hdr && Math.abs(change) * 17 >= l + extreme[p]))) {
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
