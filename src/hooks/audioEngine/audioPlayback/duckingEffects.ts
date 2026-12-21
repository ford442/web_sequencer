export const triggerSidechainDuck = (
  _audioCtx: AudioContext,
  sidechainGainNode: BiquadFilterNode,
  time: number,
  depth: number = -24, // How quiet it gets in dB
  releaseTime: number = 0.25, // How long it takes to recover (in seconds)
) => {
  const gain = sidechainGainNode.gain;

  // 1. Cancel any previous automations overlapping this new trigger
  gain.cancelScheduledValues(time);

  // 2. Anchor the value right before the drop
  gain.setValueAtTime(gain.value, time);

  // 3. The Attack: Drop the gain instantly (10ms to prevent clicking)
  gain.linearRampToValueAtTime(depth, time + 0.01);

  // 4. The Release: Return to 0 dB
  // We cannot use exponentialRampToValueAtTime with 0.0, and since we are using dB
  // for a BiquadFilterNode, we can just use setTargetAtTime or linearRampToValueAtTime.
  // setTargetAtTime creates a nice exponential-style decay back to 0.
  gain.setTargetAtTime(0.0, time + 0.01, releaseTime / 3);
};

import type { SingingVoiceManager } from "../../../engines/SingingVoiceManager";

/**
 * One root-bass note: queues it for the granulator's bass envelope follower
 * (bassEnvDepth) and ducks the bass sidechain EQ bus. Every root-bass source
 * calls this, scheduled (playSynth) and interactive (noteControls) alike:
 * bass2, partB 303 / Prophecy / macro, and the partB VoiceManager. The lead
 * (partA) paths do not. `velocity` is 0..1.
 */
export const triggerBassEQDuck = (
  _audioCtx: AudioContext,
  eqNode: BiquadFilterNode | null,
  time: number,
  duration: number,
  singingVoiceManager: SingingVoiceManager | null,
  velocity: number,
  depthDb: number = -6,
) => {
  singingVoiceManager?.pushBassTrigger(time, velocity, duration);

  if (!eqNode) return;

  const gain = eqNode.gain;

  // 1. Cancel any previous automations
  gain.cancelScheduledValues(time);

  // 2. Anchor the value
  gain.setValueAtTime(gain.value, time);

  // 3. The Attack: Drop the gain instantly (10ms to prevent clicking)
  gain.linearRampToValueAtTime(depthDb, time + 0.01);

  // 4. Hold the duck for the duration of the note
  gain.setValueAtTime(depthDb, time + duration);

  // 5. Release back to 0 dB
  gain.linearRampToValueAtTime(0.0, time + duration + 0.1);
};
