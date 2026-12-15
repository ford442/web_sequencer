/**
 * The live 303 voice strip's drive send, offline (#1773).
 *
 * Live, every 303 voice leaves through a strip in the patch
 * (`src/audio/graph/engineStrips.ts`): a dry gain and a wet gain into a
 * `WaveShaperNode` with the fixed `makeDistortionCurve(100)` curve and no
 * oversampling. `Open303Manager.setDrive(amount)` sets wet = amount and
 * dry = 1 − amount on the note's frame (`playSynth` sends it with every note:
 * the step's drive, else the part's DRIVE knob; a drive lane is sent on every
 * step by the scheduler). The offline 303 engines render the voice alone, so a
 * caller that wants the part as the strip plays it applies this stage after
 * the engine.
 */

import { OPEN303_STRIP_DRIVE_CURVE } from '@/audio/graph/engineStrips';
import { makeDistortionCurve } from '@/hooks/audioEngine/distortion';

/** One drive setting from `frame` on (a `setValueAtTime`: no ramp). */
export interface StripDriveChange {
  frame: number;
  /** Wet share, 0–1. */
  amount: number;
}

/**
 * A `WaveShaperNode` with `oversample: 'none'`, per the Web Audio spec: the
 * input maps linearly onto the curve's index range, between two points the
 * output is interpolated linearly, and outside [-1, 1] it holds the end value.
 */
export function waveShaperSample(curve: Float32Array, x: number): number {
  const n = curve.length;
  const v = ((n - 1) / 2) * (x + 1);
  if (!(v > 0)) return curve[0]; // also NaN, as the spec's "v <= 0" branch
  if (v >= n - 1) return curve[n - 1];
  const k = Math.floor(v);
  const f = v - k;
  return (1 - f) * curve[k] + f * curve[k + 1];
}

/**
 * Apply the strip's drive send to `samples` in place. `changes` are sorted by
 * frame; before the first one the send is closed (the patch's wet gain is 0).
 * A stretch at amount 0 is left untouched, bit for bit (dry gain 1).
 */
export function applyOpen303StripDrive(samples: Float32Array, changes: readonly StripDriveChange[]): void {
  if (!changes.some((c) => c.amount > 0)) return;
  const curve = makeDistortionCurve(OPEN303_STRIP_DRIVE_CURVE);
  for (let c = 0; c < changes.length; c++) {
    const amount = changes[c].amount;
    if (!(amount > 0)) continue;
    const start = Math.max(0, changes[c].frame);
    const end = Math.min(samples.length, c + 1 < changes.length ? changes[c + 1].frame : samples.length);
    const dry = 1 - amount;
    for (let i = start; i < end; i++) {
      const x = samples[i];
      samples[i] = dry * x + amount * waveShaperSample(curve, x);
    }
  }
}
