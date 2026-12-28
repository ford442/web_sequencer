import type { PhonemeData } from './sampler';

export type ReverbType = 'room' | 'plate' | 'hall';

export interface Note {
  note: string;
  pan?: number;
  velocity: number;
  length?: number;
  slide?: boolean;
  slideFormant?: boolean;
  slideFromMidi?: number;
  slideFromFormant?: number;
  slideType?: 'linear' | 'exponential';
  chord?: string[];
  characterMorph?: number;
  isHarmonyVoice?: boolean;
  timbre?: number;
  probability?: number;
  microtiming?: number;
  retrigger?: number;
  glitchChance?: number;
  reverse?: boolean;
  dynamicChops?: boolean;
  sliceIndex?: number;
  freeze?: number;
  formantShift?: number;
  formantPitchLink?: number;
  coarseTune?: number;
  fineTune?: number;
  formantLfoRate?: number;
  formantLfoDepth?: number;
  formantLfoSync?: boolean;
  customLfoShape?: number[];
  freezeLfoRate?: number;
  freezeLfoDepth?: number;
  freezeLfoSync?: boolean;
  freezeEnvDepth?: number;
  timeStretchEnvDepth?: number;
  grainPitchEnvDepth?: number;
  grainJitter?: number;
  grainPitchQuantize?: number;
  grainEnvDepth?: number;
  grainLfoRate?: number;
  grainLfoDepth?: number;
  grainPosLfoDepth?: number;
  timeSmear?: number;
  grainPanSpread?: number;
  volumeFilterMod?: number;
  vibratoDepth?: number;
  customWindowShape?: number[];
  reverbSend?: number;
  reverbType?: ReverbType;
  reverbLfoRate?: number;
  reverbLfoDepth?: number;
  bitcrush?: number;
  spectralComp?: number;
  downsample?: number;
  phonemeFilterMod?: number;
  delayLfoRate?: number;
  delayLfoDepth?: number;
  delaySend?: number;
  granularPitchShift?: number;
  windowShape?: number;
  customGrainEnvelope?: number[];
  choir?: number;
  drive?: number;
  tranceGate?: number;
  subHarmonics?: number;
  vocalChorus?: number;
  vocoder?: number;
  phonemeDelayAmount?: number;
  phonemeDelayFeedback?: number;
  transientExtraction?: number;
  consonantClarity?: number;
  consonantSaturation?: number;
  autoTune?: number;
  microtonalVariance?: number;
  drumDuckDepth?: number;
  formantEnvSync?: boolean;
  formantEnvAttack?: number;
  formantEnvDecay?: number;
  formantEnvAmount?: number;
  formantEnvFollower?: number;
  formantSidechainDepth?: number;
  envMod?: number;
  filterCutoff?: number;
  filterResonance?: number;
  gateRate?: number;
  gateDepth?: number;
  spectralPanRate?: number;
  spectralPanDepth?: number;
  vocoderMix?: number;
  vocoderFormantShift?: number;
  vocoderPreservation?: number;
  vocoderAttack?: number;
  vocoderRelease?: number;
  tremoloDepth?: number;
  tremoloRate?: number;
  breathIntensity?: number;
  phonemes?: PhonemeData[];
  /** Prophecy: Vowel formant preset 0–4 (A=0, E=1, I=2, O=3, U=4) */
  pitchAttack?: number;
  pitchDecay?: number;
  pitchAmount?: number;
  vowel?: number;
  /** Prophecy: Portamento rate 0–1 */
  portamento?: number;
  // ... other fields as needed

  spatialRouting?: number;
}

/**
 * Per-step overrides handed to sampler playback. Keys that also exist on
 * `SamplerBankParams` (vocoder, spectral pan, formant envelope, ...) override
 * the bank value for that hit only; `slideFrom*` are the glide origins the step
 * handler derives from the previous step. The note pitches travel separately;
 * `phonemes` are the step's Phoneme Painter edits, applied on top of the
 * alignment when the voice plays (#1273).
 */
export type SamplerNoteParams = Partial<Omit<Note, 'note' | 'chord'>>;

/**
 * A ReBirth rest step kept from an RBS import: the step sounds nothing, but
 * ReBirth still runs its note-on (pitch, decay and accent state, no gate) and
 * a note-off half a step later. Only the openrb-338 voice plays it
 * (docs/audio-engine/openrb338-voice.md, divergence 2).
 */
export interface RestStep {
  /** The rest's pitch, as a note name (the `Note.note` convention). */
  note: string;
  /** 0..1, as `Note.velocity`: the accent flag maps the way a note's does. */
  velocity: number;
  /** Steps from the rest to its note-off: half a ReBirth step. */
  length: number;
  /**
   * The rest step's slide flag (divergence 3): ReBirth skips its note-off and
   * plays the next note legato. Absent means false.
   */
  slide?: boolean;
}

/**
 * The parameter locks of one knob on one part (docs/automation.md, "Parameter
 * locks"): `values[step]` is the knob position (0–1) that step plays with,
 * `null` where the knob is not locked.
 */
export interface LockLane {
  values: (number | null)[];
  /** Unlocked steps between two locks glide from one to the other. Absent: stepped. */
  smooth?: boolean;
}

export interface PartSequence {
  steps: (Note | null)[];
  automation?: { [param: string]: (number | null)[] };
  /**
   * Parameter locks, by knob id of the instrument this part plays. The target
   * of a lock is that instrument, so locks go wherever the sequence goes:
   * slots, clips, copies. Absent on every part that has none.
   */
  locks?: { [param: string]: LockLane };
  /**
   * Rest steps of an RBS-imported 303 part, parallel to `steps`. A rest plays
   * only where its step is `null`; editing a step drops its entry. Absent on
   * every part that has none.
   */
  rests?: (RestStep | null)[];
}

export interface Pattern {
  partA: PartSequence;
  partB: PartSequence;
  bass2: PartSequence;
  kick: PartSequence;
  snare: PartSequence;
  closedHat: PartSequence;
  openHat: PartSequence;
  sampler: PartSequence[]; // Array of banks
}

export type TrackKey = 'partA' | 'partB' | 'bass2' | 'kick' | 'snare' | 'closedHat' | 'openHat' | 'sampler';
