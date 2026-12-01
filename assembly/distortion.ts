// assembly/distortion.ts
// @mode: assemblyscript
// @note-for-ai: The "WASM OSC distortion" (#1663): a soft-clip waveshaper that any
// oscillator engine can pick as a stage AFTER its filter. Compiled into
// `wamFilter.wasm` (see `wamFilter.ts`, which exports it) and run by
// src/audio-worklets/wam-distortion-processor.ts. Bridge: src/engines/WamDistortion.ts.
//
// Shape: the Pade [3/2] approximant of tanh, hard-limited to +-1 beyond |x| = 3
// (where it reaches exactly 1, so the curve is continuous with no branch glitch):
//
//     shape(x) = x * (27 + x^2) / (27 + 9 x^2)
//
// Cheaper than a real tanh, odd-symmetric (odd harmonics only, no DC), monotonic.
//
//   wet = shape(g * x) / shape(g)           g = 1 + drive * (MAX_GAIN - 1)
//   out = (1 - mix) * x + mix * wet
//
// The 1 / shape(g) term makes a full-scale input leave at full scale at every drive,
// so turning DRIVE up thickens the sound instead of just making it louder.
//
// drive and mix are ramped linearly across each block (`process` is called once per
// 128-frame quantum), so a knob move does not click. The first block after a reset
// starts at its target (a new note must not glide in from the last note's setting).
//
// Scalar f64, no allocation, no imports.

/** Gain at drive = 1: +27.6 dB into the shaper. */
@inline const MAX_GAIN: f64 = 24.0;

let driveTarget: f64 = 0.0;
let mixTarget: f64 = 1.0;
let driveNow: f64 = 0.0;
let mixNow: f64 = 1.0;
let primed: bool = false;

@inline function shape(x: f64): f64 {
  if (x >= 3.0) return 1.0;
  if (x <= -3.0) return -1.0;
  const x2 = x * x;
  return (x * (27.0 + x2)) / (27.0 + 9.0 * x2);
}

@inline function clamp01(v: f64): f64 {
  return v < 0.0 ? 0.0 : v > 1.0 ? 1.0 : v;
}

/** Set the targets; both are clamped to [0, 1]. The caller validates finiteness. */
export function setDistortion(drive: f64, mix: f64): void {
  driveTarget = clamp01(drive);
  mixTarget = clamp01(mix);
}

/** The next block starts at the targets (a new note), not at the last block's values. */
export function resetDistortion(): void {
  primed = false;
}

/** Shape `frames` f32 samples from `src` into `dst` (they may be the same buffer). */
export function distort(src: usize, dst: usize, frames: i32): void {
  if (!primed) {
    driveNow = driveTarget;
    mixNow = mixTarget;
    primed = true;
  }
  const step: f64 = frames > 0 ? 1.0 / <f64>frames : 0.0;
  const dDrive: f64 = (driveTarget - driveNow) * step;
  const dMix: f64 = (mixTarget - mixNow) * step;
  let drive = driveNow;
  let mix = mixNow;
  for (let i = 0; i < frames; i++) {
    let x = <f64>load<f32>(src + (<usize>i << 2));
    if (!isFinite(x)) x = 0.0; // a stray NaN must not poison the signal path
    const g = 1.0 + drive * (MAX_GAIN - 1.0);
    const wet = shape(g * x) / shape(g);
    store<f32>(dst + (<usize>i << 2), <f32>(x + mix * (wet - x)));
    drive += dDrive;
    mix += dMix;
  }
  driveNow = driveTarget;
  mixNow = mixTarget;
}
