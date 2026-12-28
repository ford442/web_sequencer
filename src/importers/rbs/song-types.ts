/**
 * RBS importer types, after conversion: the Hyphon song an import produces, its
 * options, its conversion report and its parameter locks. `types.ts` holds the
 * file side and re-exports everything here.
 */

import type { DrumKitType, Pattern, SavedSongData, SynthParams, KickParams, SnareParams, HatParams, Bass2Params } from '../../types';
import type { LaneExportSource } from './laneExport';
import type { AutomationLane, PcfSettings, RbsTrakEvent, Tb303PatternA, Tb303PatternB } from './types';
// ============================================================================
// HYPHON CONVERTED DATA (internal representation after import)
// ============================================================================

/**
 * Hyphon song structure after RBS conversion.
 * This matches Hyphon's internal SavedSongData format.
 */
export interface HyphonSong {
  /** Song version */
  version: number;
  
  /** Song metadata (converted from RbsProject) */
  metadata: {
    name: string;
    author?: string;
    importedFrom: 'rbs';
    originalSource?: string;
    importedAt: Date;
  };
  
  /** Global settings */
  tempo: number;
  timeSignature: [number, number];
  /** Song swing percent: 0–100, 50 = straight (ReBirth shuffle is converted on parse/export). */
  swing: number;
  /**
   * Pattern length in 16th steps (16 for ReBirth, 32 when `expandTo32Steps`).
   * Optional so hand-built songs stay valid; exporters treat absent as the
   * length of `pattern.partA.steps`.
   */
  stepCount?: number;
  
  /** Pattern data (converted from RBS patterns) */
  pattern: Pattern;
  
  /** Synth parameters (converted from TB-303 settings) */
  params: {
    /** TB-303 Pattern A → partA (or partB depending on arrangement) */
    synthA: SynthParams;
    
    /** TB-303 Pattern B → partB or bass2 */
    synthB: SynthParams;
    
    /** Secondary bass if both 303s used */
    bass2?: Bass2Params;
    
    /** Kick drum params (from drum kit) */
    kick: KickParams;
    
    /** Snare params (from drum kit) */
    snare: SnareParams;
    
    /** Closed hat params */
    closedHat: HatParams;
    
    /** Open hat params */
    openHat: HatParams;
    
    /** Selected drum kit type (808/909) from .rbs file */
    drumKit?: '808' | '909';
  };
  
  /** Converted automation lanes */
  automation?: HyphonAutomationLane[];

  /**
   * The saved song an export is built from (`hyphonSongFromSavedData`): its
   * lanes as they play, and everything the warnings name as left out. Absent on
   * an imported or hand-built song, whose `automation` is used instead.
   */
  exportSource?: {
    data: SavedSongData;
    lanes: LaneExportSource;
    /** The kit Hyphon is playing (not part of the saved song). */
    drumKit: DrumKitType;
  };

  /** PCF real-time filter configuration (when importPcfAsFilter is enabled) */
  pcfFilter?: {
    enabled: boolean;
    filterType: 'lp' | 'bp' | 'hp';
    cutoff: number;
    resonance: number;
    envAmount: number;
    decay: number;
    pattern: number[];
    target: {
      tb303A: boolean;
      tb303B: boolean;
      drums: boolean;
    };
  };
  
  /** Additional RBS-specific data preserved for round-trip */
  rbsMetadata?: {
    originalVersion: string;
    pcfSettings: PcfSettings;
    automation: AutomationLane[];
    tb303AParams: Omit<Tb303PatternA, 'steps'>;
    tb303BParams: Omit<Tb303PatternB, 'steps'>;
  };

  /** Song arrangement data (populated when file contains full IFF song with GLOB + TRKL).
   *  Contains multi-pattern banks + arrangement events for SongMode playback. */
  songArrangement?: {
    /** Play mode: 'pattern' (single loop) or 'song' (multi-pattern arrangement) */
    mode: 'pattern' | 'song';
    /** Pattern banks per track (up to 32 patterns each, mapped to Hyphon trackStorage slots) */
    trackStorage: {
      partA: (Pattern['partA'] | null)[];
      partB: (Pattern['partB'] | null)[];
      bass2: (Pattern['bass2'] | null)[];
      kick: (Pattern['kick'] | null)[];
      snare: (Pattern['snare'] | null)[];
      closedHat: (Pattern['closedHat'] | null)[];
      openHat: (Pattern['openHat'] | null)[];
    };
    /** Song structure (ordered pattern slot indices per track per measure) */
    songStructure: Array<Record<string, number | null>>;
    /** Active pattern slot per track (from measure 0 / first reference) */
    activeTrackSlots?: Record<string, number>;
    /** Loop start bar (0-based) */
    loopStart?: number;
    /** Loop end bar (0-based) */
    loopEnd?: number;
    /** Raw TRAK events preserved for arrangement / debugging */
    trakEvents?: RbsTrakEvent[];
    /** Sub-step knob automation events (paramChange only — excludes pattern select). */
    trakParamEvents?: RbsTrakEvent[];
    /** Export-time notes from baking the arrangement timeline (#1494). */
    exportWarnings?: string[];
    /** Per-slot TB-303 knob params from DEVL pattern banks (song-mode pattern recall). */
    trackParamStorage?: {
      synthA: (Partial<SynthParams> | null)[];
      synthB: (Partial<SynthParams> | null)[];
      bass2: (Partial<Bass2Params> | null)[];
    };
  };
}

/**
 * Hyphon automation lane format
 * Converted from RBS automation lanes
 */
export interface HyphonAutomationLane {
  /** Target track/parameter */
  target: 'synthA' | 'synthB' | 'bass2' | 'kick' | 'snare' | 'closedHat' | 'openHat' | 'master';
  
  /** Parameter name within the target */
  parameter: string;
  
  /** Lane name for display */
  name: string;
  
  /** Automation points: [stepIndex (0-31), normalizedValue (0-1)] */
  points: [number, number][];
  
  /** Interpolation type for value transitions */
  interpolation: 'step' | 'linear' | 'smooth';
  
  /** Original value range from RBS */
  originalRange: [number, number];
}

// ============================================================================
// IMPORT OPTIONS
// ============================================================================

/**
 * Options for RBS import conversion
 */
export interface RbsImportOptions {
  /** Which Hyphon track receives TB-303 Pattern A */
  tb303ATarget: 'partA' | 'partB' | 'bass2';
  
  /** Which Hyphon track receives TB-303 Pattern B */
  tb303BTarget: 'partA' | 'partB' | 'bass2';

  /**
   * 303 voice written to the tracks `tb303ATarget` / `tb303BTarget` route the
   * TB-303s to. Default 'stock' (Stock Open303). 'openrb338-auto' picks the
   * openrb-338 sound mode from the file version: 1.x → Vintage, 2.x+ → 2.0.
   * Optional so older callers that build options by hand keep working.
   */
  tb303Voice?: RbsTb303Voice;

  /**
   * Per-303 voice overrides. When set, they replace `tb303Voice` for that
   * TB-303 only, so 303 A and 303 B can use different openrb-338 modes
   * (e.g. A = Vintage, B = 2.0). Undefined = inherit `tb303Voice`.
   */
  tb303VoiceA?: RbsTb303Voice;
  tb303VoiceB?: RbsTb303Voice;
  
  /** Whether to convert PCF to filter automation */
  convertPcfToAutomation: boolean;
  
  /** Whether to import swing settings */
  importSwing: boolean;
  
  /** Drum kit mapping preference */
  drumKitMapping: 'auto' | '808' | '909';
  
  /** Whether to preserve original 303 step count (16) or expand to Hyphon (32) */
  expandTo32Steps: boolean;
  
  /** Whether to interpolate automation curves (smooth transitions) */
  interpolateAutomation: boolean;
  
  /** Whether to quantize timing to 16th notes */
  quantizeTo16th: boolean;
  
  /** Whether to import PCF as per-track filters instead of automation */
  importPcfAsFilter: boolean;
}

/** RBS import choices for the TB-303 voice (see `RbsImportOptions.tb303Voice`). */
export type RbsTb303Voice = 'stock' | 'openrb338-auto' | 'openrb338-vintage' | 'openrb338-2.0';

// Import option defaults + TB-303 routing live in importOptions.ts so that
// trakControllers.ts can use them without an import cycle through this barrel.
export { DEFAULT_RBS_IMPORT_OPTIONS, resolveTb303Target } from './importOptions';

// ============================================================================
// CONVERSION UTILITY TYPES
// ============================================================================

/**
 * Statistics for step conversion
 */
export interface StepConversionStats {
  /** Number of slides preserved */
  slideCount: number;
  /** Number of accents preserved */
  accentCount: number;
  /** Number of ties handled */
  tieCount: number;
  /** Total steps after expansion */
  totalSteps: number;
}

/**
 * Enhanced parameter mapping with conversion details
 */
export interface DetailedParameterMapping {
  source: string;
  target: string;
  originalValue: number | string;
  convertedValue: number | string;
  formula?: string;
}

// ============================================================================
// PARAMETER LOCKS
// ============================================================================

/**
 * Per-step parameter lock — a one-off parameter override applied for exactly
 * one sequencer step.
 *
 * Analogous to Elektron's "parameter lock" concept; in ReBirth this corresponds
 * to per-step accent/slide flags and (when present) per-step PCF overrides.
 *
 * During import, `RbsImporter.generateParameterLocks()` converts these from
 * per-step TB-303 and PCF data and stores them alongside the song.  At
 * playback, the AutomationScheduler converts active locks into time-stamped
 * parameter changes so each step receives the correct value independently.
 *
 * @see RbsImporter.generateAccentSlideAutomation
 * @see AutomationScheduler._apply303Param
 */
export interface RbsParameterLock {
  /** Target instrument/track. */
  target: 'synthA' | 'synthB' | 'bass2' | 'kick' | 'snare' | 'closedHat' | 'openHat' | 'master';
  /**
   * Parameter name — matches the names used by AutomationScheduler
   * (e.g. `'accent'`, `'slide'`, `'filterCutoff'`).
   */
  parameter: string;
  /** 0-based step index within the pattern (0–31). */
  step: number;
  /** Locked value, normalised to the 0–1 range. */
  value: number;
}
