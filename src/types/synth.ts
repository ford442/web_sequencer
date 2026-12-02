import type { TB303ModelId } from '../engines/TB303Models';
import type { TB303VoiceExtra } from '../engines/tb303VoiceExtra';
export type { TB303ModelId, TB303Model, TB303ModelInfo, Engine303Family } from '../engines/TB303Models';
export type { TB303VoiceExtra } from '../engines/tb303VoiceExtra';
export type { HighFidCoefficients } from '../audio-worklets/liveHighFidCoefficients';

/**
 * Selectable oscillator waveforms. Every prefix here resolves to a live engine
 * through `parseWaveform` + `ENGINE_CATALOG` (#1294) — nothing in this union
 * falls through to an undocumented `OscillatorNode`.
 *
 * `cpp-*` is the C++ windowed-sinc BLEP kernel (emscripten/cpp_osc.cpp, its own
 * standalone public/cpp_osc.wasm) running in an AudioWorklet, one node per
 * voice (#1665). It had no renderer at all before that — #1294 removed it for
 * silently playing an OscillatorNode — and old `cpp-saw/sqr/tri/sin` songs now
 * load as-is. `cpp-rand` never had a sound; `LEGACY_WAVEFORM_ALIASES` rewrites
 * it (visibly) to `cpp-saw`.
 *
 * `dwgs-*` is Hyphon's take on Korg's Digital Waveform Generator System
 * (#1666): harmonic-recipe waves rendered additively by a Rust kernel
 * (dwgs-audio/ → public/dwgs_osc.wasm) in an AudioWorklet, one node per voice.
 * The mode existed before only as orphan panel art (deleted in #1294).
 *
 * `rust-*` is the Rust PolyBLEP kernel running in an AudioWorklet, one node per
 * voice (#1664). It was removed in #1294 when it was a main-thread buffer dump;
 * it came back as a worklet, and old `rust-saw` / `rust-sqr` songs load as-is.
 *
 * `macro-*` are the 24 models of the macro engine family (Plaits DSP, MIT) —
 * the id names the model; `SynthParams.macro` carries its knobs. The order
 * and ids are persisted: see MACRO_ENGINES in engines/MacroParams.ts.
 *
 * `wam-*` is Hyphon's AssemblyScript wavetable kernel and is labelled
 * "WASM OSC" in the UI — it is NOT Web Audio Modules 2.0 (ADR 0001). The ids
 * keep the `wam-` prefix so existing projects keep loading.
 */
export type Waveform =
  | 'sawtooth' | 'square' | 'triangle' | 'sine'
  | 'pyodide-saw' | 'pyodide-square' | 'pyodide-sine'
  | 'wgsl-saw' | 'wgsl-sqr' | 'wgsl-tri' | 'wgsl-sin'
  | 'wam-saw' | 'wam-sqr' | 'wam-tri' | 'wam-sin'
  | 'rust-saw' | 'rust-sqr' | 'rust-tri' | 'rust-sin'
  | 'cpp-saw' | 'cpp-sqr' | 'cpp-tri' | 'cpp-sin'
  | DwgsWaveform
  | 'wav-saw' | 'wav-sqr'
  | '303-saw' | '303-sqr'
  | 'prophecy-saw' | 'prophecy-sqr' | 'prophecy-tri' | 'prophecy-pulse'
  | MacroWaveform;

/**
 * The DWGS family (#1666), in kernel order (DWGS_WAVES in engines/dwgsWaves.ts):
 * the suffix names a wave — a harmonic recipe, or the keyboard-tracking noise —
 * not a basic shape. The order is persisted; append only.
 */
export type DwgsWaveform =
  | 'dwgs-saw' | 'dwgs-sqr' | 'dwgs-piano' | 'dwgs-epiano' | 'dwgs-clav' | 'dwgs-organ'
  | 'dwgs-brass' | 'dwgs-reed' | 'dwgs-strings' | 'dwgs-guitar' | 'dwgs-dist' | 'dwgs-bass'
  | 'dwgs-digibass' | 'dwgs-bell' | 'dwgs-vox' | 'dwgs-sine' | 'dwgs-noise';

/** The macro engine family, in native engine order (MACRO_ENGINES). */
export type MacroWaveform =
  | 'macro-va-vcf' | 'macro-phase-dist' | 'macro-fm6-a' | 'macro-fm6-b' | 'macro-fm6-c'
  | 'macro-wave-terrain' | 'macro-string-machine' | 'macro-chiptune'
  | 'macro-va' | 'macro-waveshaper' | 'macro-fm2' | 'macro-grain'
  | 'macro-additive' | 'macro-wavetable' | 'macro-chords' | 'macro-speech'
  | 'macro-swarm' | 'macro-noise' | 'macro-particle' | 'macro-string'
  | 'macro-modal' | 'macro-bass-drum' | 'macro-snare' | 'macro-hihat';

/**
 * Knobs of a `macro-*` part (engines/MacroParams.ts). Every field is optional
 * so older songs and partial presets load; missing ones take
 * DEFAULT_MACRO_PARAMS. The model itself is the waveform id, not a field here.
 */
export interface MacroSynthParams {
  /** 0–1, meaning per model (MACRO_ENGINES[i].knobs). */
  harmonics?: number;
  timbre?: number;
  morph?: number;
  /** 0–1: LPG release in gate mode, the whole envelope in ping mode. */
  decay?: number;
  /** 0 = VCA, 1 = low-pass gate. */
  lpgColour?: number;
  /** 1–8 voices; 1 = mono with legato slides. */
  polyphony?: number;
  /** Internal decay envelope → pitch / TIMBRE / MORPH, −1…1. */
  fmMod?: number;
  timbreMod?: number;
  morphMod?: number;
  /** Stereo width from the AUX output, 0–1. */
  spread?: number;
  /** Portamento 0–1 (0 = off, 1 ≈ 1 s). */
  glide?: number;
  /** 'gate' holds the LPG open for the note's length; 'ping' strikes it like the module. */
  lpgMode?: 'gate' | 'ping';
  /** OUT → AUX crossfade on the mid channel, 0–1. */
  auxMix?: number;
}

/**
 * Response of a synth voice's resonant filter (#1663). The numbering the kernels
 * use (0 / 1 / 2) is `FILTER_TYPE_ID` in `engines/backends/filterSource.ts`.
 */
export type FilterType = 'lp' | 'bp' | 'hp';

/**
 * Whose filter shapes a voice:
 *   - `native` — the voice's own `BiquadFilterNode` (the default, and what every
 *     song saved before this field existed uses);
 *   - `wam`    — the "WASM OSC" filter: the AssemblyScript kernel's resonant
 *     biquad (`assembly/biquad.ts`), run as a worklet stage after *any*
 *     oscillator engine;
 *   - `rust`   — the "Rust" filter (#1672): the Rust kernel's RBJ biquad
 *     (`rust-audio/`), the same kind of stage, also after *any* oscillator
 *     engine (including `rust-*`, which is not special-cased);
 *   - `cpp`    — the "C++" filter (#1673): the C++ kernel's trapezoidal state
 *     variable filter (`emscripten/cpp_osc.cpp`), the same kind of stage with
 *     the same LP/BP/HP response, after *any* oscillator engine (incl. `cpp-*`);
 *   - `dwgs`   — the "DWGS" filter (#1674): the DWGS kernel's 4-pole ladder
 *     with saturated feedback (`dwgs-audio/`), modelled on the DW-6000 /
 *     DW-8000's analog 24 dB/oct filter — a deliberately *different* sound
 *     (steeper slopes, ladder resonance), the same kind of stage, after *any*
 *     oscillator engine (incl. `dwgs-*`);
 *   - `webgpu` — the "WebGPU" filter (#1675): the `wgsl-*` kernel with the RBJ
 *     response folded into every harmonic of the shape it renders. A GPU cannot
 *     run inside an AudioWorklet, so it is a *table* filter, not a stage: the
 *     note plays the part's saw / square / triangle / sine as a GPU-rendered,
 *     filtered, looped table — whichever oscillator engine the part names;
 *   - `pyodide` — the "Pyodide" filter (#1676): NumPy/SciPy in the vendored
 *     CPython. Python cannot run in an AudioWorklet either, so it is the same
 *     kind of *table* filter: the note plays the part's saw / square / triangle
 *     / sine as a looped table whose harmonics are scaled and phased by SciPy's
 *     `freqz` of the RBJ biquad (the steady state of the native filter).
 * If a source cannot run, the voice falls back to `native` and says so (never
 * silently). The exceptions are a `webgpu` bank that is still being baked and a
 * `pyodide` runtime that is still loading: those notes use the native filter
 * (the same response) and are logged as a warm-up, not raised as a degradation.
 */
export type FilterSource = 'native' | 'wam' | 'rust' | 'cpp' | 'dwgs' | 'webgpu' | 'pyodide';

/**
 * Whose waveshaper distorts a voice, AFTER its filter (#1663), independent of the
 * oscillator and the filter source:
 *   - `none` — no distortion (the default, and what every song saved before this
 *     field existed uses);
 *   - `native` — the "JS" distortion: a graph-native `WaveShaperNode` on a `tanh`
 *     soft-clip curve (the distortion twin of the `native` filter). Nothing it needs can
 *     be missing, so it is always available — the terminal fallback every other source
 *     drops back to;
 *   - `wam`  — the "WASM OSC" distortion: the AssemblyScript kernel's soft-clip
 *     waveshaper (`assembly/distortion.ts`), a worklet stage after *any* oscillator
 *     engine and *any* filter source;
 *   - `rust` — the "Rust" distortion: the Rust kernel's `f32x4` soft-clip waveshaper
 *     (`rust-audio/`, same curve and gain law), the same kind of stage;
 *   - `cpp` — the "C++" distortion: the C++ kernel's tanh soft clip
 *     (`emscripten/cpp_osc.cpp`: a Padé [7/6] approximant of tanh, gain exponential in
 *     drive, `f32x4` SIMD where the build has it), the same kind of stage after *any*
 *     oscillator engine (incl. `cpp-*`) and *any* filter source;
 *   - `dwgs` — the "DWGS" distortion: the DWGS kernel's biased diode-pair saturation
 *     (`dwgs-audio/`, asymmetric, so it adds even harmonics; DC-blocked), the same
 *     kind of stage;
 *   - `webgpu` — the "WebGPU" distortion: a waveshaper *table* baked on the GPU, one
 *     curve per drive step, played through a native `WaveShaperNode` (a GPU cannot run
 *     inside the audio thread, so it renders the table ahead of time, as the WebGPU
 *     filter does);
 *   - `pyodide` — the "Pyodide" distortion: a waveshaper *table* rendered by SciPy
 *     (`scipy.special.erf`, a Gaussian-CDF saturator), one curve per drive step, played
 *     through a native `WaveShaperNode` (CPython cannot run inside the audio thread
 *     either; it loads on demand, like the Pyodide filter).
 * If a source other than `native` cannot run, the note uses the `native` distortion
 * and says so (never silently); `native` itself only fails on a context with no
 * `WaveShaperNode`, and then the note plays undistorted, said out loud.
 */
export type DistortionSource = 'none' | 'native' | 'wam' | 'rust' | 'cpp' | 'dwgs' | 'webgpu' | 'pyodide';

export interface SynthParams {
  waveform: Waveform;
  pitch: number; // Semitones adjustment
  filterCutoff: number; // Hz
  filterResonance: number; // Q factor
  /** Low / band / high pass. Absent means `lp`. */
  filterType?: FilterType;
  /** Which filter implementation runs it. Absent means `native`. */
  filterSource?: FilterSource;
  /** Post-filter waveshaper. Absent means `none`. */
  distortionSource?: DistortionSource;
  /** Distortion drive 0-1. Absent means `DEFAULT_DISTORTION_DRIVE`. */
  distortionDrive?: number;
  /** Distortion dry / shaped mix 0-1. Absent means `DEFAULT_DISTORTION_MIX`. */
  distortionMix?: number;
  filterMode?: number; // 0-1 (filter mode toggle)
  drive?: number;
  attack: number;
  decay: number;
  sustain: number; // 0-1 (level)
  release: number; // seconds
  length: number; // seconds (gate time)
  volume: number; // 0-1
  pan?: number; // Stereo pan (-1 to 1)
  delayTime: number; // seconds
  delayFeedback: number; // 0-1
  delayMix: number; // 0-1 (wet/dry)
  /** Legacy DSP engine field for '303-saw'/'303-sqr' waveforms. Superseded by
   *  model303 but still written on save so older builds load songs correctly. */
  engine303?: Engine303;
  /** Selected 303 voice/model (see engines/TB303Models.ts). Defaults to 'stock-open303'. */
  model303?: TB303ModelId;
  /** Per-song state for the high-fid voice: live A/B + diode-ladder coefficients (L2/L3). */
  model303Extra?: TB303VoiceExtra;
  /** Prophecy: Vowel formant preset 0–4 (A=0, E=1, I=2, O=3, U=4) */
  pitchAttack?: number;
  pitchDecay?: number;
  pitchAmount?: number;
  vowel?: number;
  /** Prophecy: Portamento rate 0–1 (0=instantaneous, 1=max glide) */
  portamento?: number;
  /** Prophecy: Formant frequency shift 0–1 */
  formantShift?: number;
  formantPitchLink?: number;
  coarseTune?: number;
  fineTune?: number;
  /** @deprecated CPP oscillator family removed (#1294); kept so old songs load. */
  cppFine?: number;
  /** Macro engine knobs — only read when `waveform` is a `macro-*` id. */
  macro?: MacroSynthParams;
}

/** TB-303 DSP engine selection.
 *  - 'open303': custom synthesizer (open303_wrapper.cpp, open303_* API)
 *  - 'jc303':   authentic rosic::Open303 (jc303_wrapper.cpp, jc303_* API)
 */
export type Engine303 = 'open303' | 'jc303';

/**
 * High-level oscillator family / "engine type" for theming and UI grouping.
 * Replaces/augments the flat waveform buttons with a themed selector.
 * Each type maps to a group of waveforms and carries visual theme data.
 */
export type OscillatorType =
  | 'javascript'   // Native Web Audio OscillatorNode (saw/sqr/tri/sin)
  | 'pcm'          // Pre-rendered WAV samples
  | 'open303'      // Custom Open303 TB-303 engine (WASM)
  | 'jc303'        // Authentic JC303 / rosic::Open303 (per-voice)
  | 'prophecy'     // Korg Prophecy formant engine
  | 'pyodide'      // Python/Pyodide software oscillators
  | 'webgpu'       // WGSL/WebGPU GPU oscillators (pre-rendered wavetables)
  | 'wam'          // AssemblyScript WASM wavetable kernel — NOT Web Audio Modules 2.0
  | 'rust'         // Rust PolyBLEP kernel, AudioWorklet voice per synth voice (#1664)
  | 'cpp'          // C++ windowed-sinc BLEP kernel, AudioWorklet voice per synth voice (#1665)
  | 'dwgs'         // DWGS additive harmonic-recipe waves (Rust), AudioWorklet voice per synth voice (#1666)
  | 'macro';       // Macro engine family (Plaits DSP, polyphonic native worklet)

export interface Bass2Params {
  waveform: '303-saw' | '303-sqr';
  cutoff: number;
  resonance: number;
  filterMode: number;
  drive?: number;
  decay: number;
  accent: number;
  envMod: number;
  volume: number;
  pitch: number;
  pan?: number;
  /** Legacy DSP engine field. Superseded by model303 but still written on save. */
  engine303?: Engine303;
  /** Selected 303 voice/model (see engines/TB303Models.ts). Defaults to 'stock-open303'. */
  model303?: TB303ModelId;
  /** Per-song state for the high-fid voice: live A/B + diode-ladder coefficients (L2/L3). */
  model303Extra?: TB303VoiceExtra;
  /**
   * Slide/portamento time (0–1 normalized, where 0.33 ≈ 60 ms TB-303 default).
   * Maps to Open303Params.slideTime for the Devil Fish MOD.
   */
  slideTime?: number;
}
