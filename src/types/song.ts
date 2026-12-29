import type { Pattern, TrackKey } from './pattern';
import type { SynthParams, Bass2Params } from './synth';
import type { KickParams, SnareParams, HatParams } from './drums';
import type { SamplerParams } from './sampler';
import type { UnifiedAutomationLane, ResolvedTrakEvent } from './automation';
import type { SongModulation } from './modulation';

export interface SongStep {
  patternIndex: number;
}

export interface SongStructure {
  length: number;
  steps: SongStep[];
  currentSongStep: number;
}

/** Fields every arrangement clip has, pattern or audio. */
interface ClipBase {
  /** Stable within the song (`clip-N`). */
  id: string;
  /** Song-timeline position of the left edge, in 16th steps. */
  startStep: number;
  /** Steps the clip occupies; may be shorter (trim) or longer (loop) than its source. */
  lengthSteps: number;
  /**
   * Steps of the source skipped at the left edge. A head trim moves
   * `startStep` and bumps this, so the content stays where it was. Absent = 0.
   */
  offsetSteps?: number;
}

/**
 * One region on the linear arrangement timeline that references a pattern
 * slot in `trackStorage` — it never copies notes (same rule as session clips).
 */
export interface PatternClip extends ClipBase {
  /** Absent on every clip saved before v6; absent = 'pattern'. */
  kind?: 'pattern';
  track: TrackKey;
  /** `trackStorage[track][patternSlot]`. */
  patternSlot: number;
  /** Repeat the pattern to fill `lengthSteps`; false = play it once, then rest. */
  loop: boolean;
  /**
   * Clip-local automation (#1494). Same lane shape as the song lanes, but a
   * point's `step` is the clip-local position: 0 is the clip's left edge and
   * `lengthSteps` its right edge. Where the clip sounds, a clip lane wins
   * over a song lane on the same `target:parameter`. Absent = none.
   */
  lanes?: UnifiedAutomationLane[];
}

/** An audio track of the song: `audio-1` … `audio-N` (see `AUDIO_TRACK_KEYS`). */
export type AudioTrackKey = `audio-${number}`;

/** How an audio clip follows the song tempo. P1 plays `off` only. */
export type AudioClipWarp = 'off' | 'repitch' | 'stretch';

/**
 * One region of recorded or imported audio on an audio track (#1629, v6).
 *
 * The source is media in the content-addressed media store (`mediaId` is the
 * SHA-256 of the stored file). With `warp: 'off'` it plays at its own rate:
 * the clip is anchored `offsetSteps` before its left edge, where source frame
 * `offsetFrames` sounds, and the source then runs in real time. A head trim
 * or a split moves `offsetSteps` only, so the two halves of a split stay
 * aligned at any tempo.
 */
export interface AudioClip extends ClipBase {
  kind: 'audio';
  track: AudioTrackKey;
  /** SHA-256 (hex) of the media file; `SavedSongData.media` describes it. */
  mediaId: string;
  /** Source frame at the anchor (slip, sample-accurate). */
  offsetFrames: number;
  /** Clip gain in dB. */
  gainDb: number;
  /** Linear fade at the left edge, in source frames. Absent = 0. */
  fadeInFrames?: number;
  /** Linear fade at the right edge, in source frames. Absent = 0. */
  fadeOutFrames?: number;
  warp: AudioClipWarp;
  /** Tempo the source was played at (a `stretch` / `repitch` clip needs it). */
  sourceBpm?: number;
  /**
   * The takes stacked in the clip (v8, #1812), oldest first. With takes, `comp`
   * says which one plays where, and `mediaId` / `offsetFrames` repeat the first
   * take's for a reader that knows one source per clip.
   */
  takes?: AudioTake[];
  /** The comp: sorted, first entry at 0. An entry plays until the next one. */
  comp?: CompEntry[];
}

/** One recording stacked in an audio clip (v8, #1812). */
export interface AudioTake {
  id: string;
  name: string;
  mediaId: string;
  /** Where the take is anchored, in steps from the clip's anchor. */
  atStep: number;
  /**
   * Source frame that sounds at `atStep`: the recording latency is in here, never
   * cut from the file. Negative: the file begins after `atStep`.
   */
  offsetFrames: number;
}

/** From `fromStep` (steps from the clip's anchor) on, the comp plays `take`. */
export interface CompEntry {
  fromStep: number;
  take: string;
}

/** A clip on the arrangement timeline, discriminated on `kind`. */
export type ArrangementClip = PatternClip | AudioClip;

/**
 * An audio track (v6). `gainDb` and `pan` are its fader and pan; the rest of
 * its strip (EQ, sends, mute, solo) is `SavedSongData.mixer[id]` (v7).
 */
export interface AudioTrack {
  id: AudioTrackKey;
  name: string;
  /** Fader, in dB (0 = unity). */
  gainDb: number;
  /** -1 (left) … 1 (right). */
  pan: number;
}

/** A mixer channel: one of the eight sequencer tracks or an audio track (#1629). */
export type MixTrackKey = TrackKey | AudioTrackKey;

/**
 * The strip EQ and the patch bay's `eq4` node (#1796): low shelf, two peaking
 * bands, high shelf. Frequencies in Hz, gains in dB. All gains at 0 is flat.
 */
export interface Eq4Settings {
  lowFreq: number;
  lowGain: number;
  lowMidFreq: number;
  lowMidGain: number;
  lowMidQ: number;
  highMidFreq: number;
  highMidGain: number;
  highMidQ: number;
  highFreq: number;
  highGain: number;
}

/** One track's mixer strip (v7, #1796): input → EQ → gain → pan → sends. */
export interface MixerStrip {
  /** Fader in dB; 0 = unity, the bottom of the range is off. Always 0 on an audio track (`AudioTrack.gainDb`). */
  gainDb: number;
  /** -1 (left) … 1 (right). Always 0 on an audio track (`AudioTrack.pan`). */
  pan: number;
  eq: Eq4Settings;
  /** Post-fader send levels, 0–1 linear. */
  reverbSend: number;
  delaySend: number;
  mute: boolean;
  solo: boolean;
}

/** Every channel's strip. Saved whole, so two people editing one strip merge field by field. */
export type SongMixer = Record<MixTrackKey, MixerStrip>;

/** What the song knows about one piece of media, so it can name and size it without the file. */
export interface MediaRef {
  /** Name of the file it was imported from (display only). */
  name: string;
  sampleRate: number;
  channels: number;
  /** Length in frames. */
  frames: number;
}

/**
 * The linear arrangement (#1342): the song's record, played by the one
 * worklet clock. Song Mode's `songStructure` is a projection of this.
 */
export interface Arrangement {
  clips: ArrangementClip[];
  /** Loop point of the song in 16th steps (at least the last clip's end). */
  lengthSteps: number;
  /** The braces on the ruler (v8, #1812). Absent = none drawn. */
  range?: ArrangementRange;
}

/** `loop`: playback repeats the range. `punch`: an audio recording begins and ends with it. */
export type ArrangementRangeMode = 'off' | 'loop' | 'punch';

/** Steps `[startStep, endStep)` of the song between the braces. Exports ignore it. */
export interface ArrangementRange {
  startStep: number;
  endStep: number;
  mode: ArrangementRangeMode;
}

/** How the tempo gets to the next event: held, or a straight line of BPM over beats. */
export type TempoCurve = 'step' | 'ramp';

/** From `beat` (quarter notes from song step 0) on, the tempo is `bpm` (#1828). */
export interface TempoEvent {
  /** Stable, so edits to different events merge between peers. */
  id: string;
  beat: number;
  bpm: number;
  /** The segment from this event to the next one. The last event holds. */
  curve: TempoCurve;
}

/** From `bar` (counted from 0) on, bars are `numerator`/`denominator` (#1828). */
export interface MeterEvent {
  id: string;
  bar: number;
  numerator: number;
  denominator: number;
}

/** The song's tempo and meter track, each list sorted with one event per place. */
export interface SongTempoMap {
  tempo: TempoEvent[];
  meter: MeterEvent[];
}

export interface SavedSongData {
  /**
   * Schema version: 1 = 8 pattern slots, 2 = 32 slots, 3 = 32 slots + session,
   * 4 = song meter (`stepCount`, `timeSignature`, `trackLengths`, `swing` are
   * written and honoured). v1–v3 load as 32 steps, 4/4, straight.
   * 5 = `arrangement` (timeline clips); v1–v4 derive it from `songStructure`.
   * 6 = audio clips on the arrangement, `audioTracks` and `media`; a v5 song
   *     is a valid v6 song with no audio tracks (the migration is the identity).
   * 7 = `mixer` (channel strips, mute and solo, #1796); a v6 song gets neutral
   *     strips, which add nothing to the signal path.
   * 8 = takes and comps in audio clips, and the arrangement's `range` (#1812);
   *     a v7 song has neither (the migration is the identity).
   * 9 = `tempoMap` (tempo and meter events, #1828). Only a song that has
   *     events is written as v9; any other stays v8, byte for byte.
   */
  version?: number;
  pattern: Pattern;
  params: {
    synthA: SynthParams;
    synthB: SynthParams;
    bass2?: Bass2Params;
    kick: KickParams;
    snare: SnareParams;
    closedHat: HatParams;
    openHat: HatParams;
    sampler: SamplerParams;
  };
  trackStorage: Record<string, unknown>;
  activeTrackSlots: Record<string, number>;
  /** Song Mode measures. From v5 a projection of `arrangement`, kept for old readers. */
  songStructure: unknown[];
  /** Linear arrangement (v5+). Absent = derived from `songStructure` on load. */
  arrangement?: Arrangement;
  /** Audio tracks (v6), in lane order. Absent = none. */
  audioTracks?: AudioTrack[];
  /**
   * Media the audio clips reference (v6), by media id. The audio itself is in
   * the media store (`media/<id>.f32`), never in the song. Absent = none.
   */
  media?: Record<string, MediaRef>;
  /** Channel strips, mute and solo (v7, #1796). Absent = neutral strips, nothing muted. */
  mixer?: SongMixer;
  tempo: number;
  /**
   * Time signature as `[numerator, denominator]` (e.g. `[4, 4]`, `[3, 4]`).
   * Optional: songs saved before this field existed load unchanged and are
   * treated as `[4, 4]`.
   */
  timeSignature?: [number, number];
  /**
   * Tempo and meter changes along the arrangement (v9, #1828). Absent = `tempo`
   * and `timeSignature` hold for the whole song. Pattern and session playback
   * always use those two.
   */
  tempoMap?: SongTempoMap;
  /**
   * Shuffle amount, 0–100 where 50 = straight (MPC-style percent of the step
   * pair given to the on-beat; 66.7 = triplet, 75 = hardest the clock plays).
   * Shared unit with the AI song format; `.rbs` shuffle is converted on import.
   * Optional: absent means straight. Drives the transport clock on load.
   */
  swing?: number;
  /**
   * Master pattern length in 16th-note steps (1–64). Song-wide: every pattern
   * and Song Mode measure has this length. Absent = 32.
   */
  stepCount?: number;
  /** Per-track loop lengths (polyrhythm). Absent key = follow `stepCount`. */
  trackLengths?: Partial<Record<TrackKey, number>>;
  ambianceUrl?: string;
  backgroundImage?: string;
  embeddedSamples?: { [bankIndex: number]: string };
  ttsPhrases?: string[];
  /** Persisted automation lanes (from .rbs import, recordings, or AI) */
  automationLanes?: UnifiedAutomationLane[];
  /**
   * LFOs, envelope followers and random sources that move knobs, and the seed
   * of their random values. Absent = none; validated on load
   * (`normalizeModulation`). The older `*Lfo*` fields of notes and sampler
   * banks are their own and stay where they are.
   */
  modulation?: SongModulation;
  /**
   * Per-track note FX chains (#1345): arp / ratchet / chord / euclid /
   * humanize. Absent = no chains; validated on load (`normalizeSongNoteFx`).
   */
  noteFx?: import('../sequencer/noteFx/types').SongNoteFx;
  /** GLOB loop start bar from an imported .rbs (0-based). */
  rbsLoopStart?: number;
  /** GLOB loop end bar from an imported .rbs (0-based). */
  rbsLoopEnd?: number;
  /** PCF filter snapshot from an imported .rbs (re-export + PcfEffect). */
  pcfFilter?: {
    enabled: boolean;
    filterType: 'lp' | 'bp' | 'hp';
    cutoff: number;
    resonance: number;
    envAmount: number;
    decay: number;
    pattern: number[];
    target: { tb303A: boolean; tb303B: boolean; drums: boolean };
  };
  /** Per-slot TB-303 knobs from DEVL banks (song-mode pattern recall). */
  trackParamStorage?: {
    synthA: (Partial<SynthParams> | null)[];
    synthB: (Partial<SynthParams> | null)[];
    bass2: (Partial<Bass2Params> | null)[];
  };
  /** Preserved TRAK events for .rbs re-export. */
  rbsTrakEvents?: ResolvedTrakEvent[];
  /**
   * MIDI note output hint (#1798): channel and drum note per track. Routing
   * itself is machine-local; the local settings override this.
   */
  midiOutHints?: import('../midi/noteOut/routing').SongMidiOutHints;
  /** Per-song MIDI CC / note → control mappings */
  midiMappings?: import('./midi').MidiBinding[];
  /** WAM2 plugin slots (identity, version, param/plugin state). */
  wam2?: import('../audio/wam').Wam2SongPayload;
  /** Session / clip launcher document (v3+). Absent on v1/v2 songs — migrated on load. */
  session?: import('../session/types').SessionDocument;
  /**
   * Patch bay routing. Holds only the preset id when the routing is stock, so
   * songs that never touched the patch bay do not grow.
   */
  audioGraph?: import('../audio/graph').SerializedAudioGraph;
}
