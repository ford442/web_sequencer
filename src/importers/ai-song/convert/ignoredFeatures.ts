/** Harmonizer and phoneme painter settings, cleaned up. No import path attaches them to a song yet. */

import type { AIHarmonizerConfig, AIPhonemePainterConfig, AISamplerBankData, AITrackData } from '../types';
import { clamp } from '../../../utils/math';
import type { ConversionLog } from './conversionLog';

/**
 * Convert harmonizer configuration
 */
export function convertHarmonizer(trackData: AITrackData): AIHarmonizerConfig | null {
  if (!trackData.harmonizer?.enabled) {
    return null;
  }

  const config = trackData.harmonizer;

  // Validate and clamp values
  return {
    enabled: true,
    voices: validateHarmonizerVoices(config.voices),
    harmonyType: config.harmonyType,
    intervals: config.intervals,
    formantShift: clamp(config.formantShift, -12, 12),
    detune: clamp(config.detune, -50, 50),
    spread: clamp(config.spread, 0, 100)
  };
}

/**
 * Convert phoneme painter configuration
 */
export function convertPhonemePainter(log: ConversionLog, bankData: AISamplerBankData): AIPhonemePainterConfig | null {
  if (!bankData.phonemePainter?.enabled) {
    return null;
  }

  const config = bankData.phonemePainter;

  // Validate mappings
  const validMappings = config.mapping.filter(m => 
    typeof m.step === 'number' && 
    m.step >= 0 && 
    m.step < 32 &&
    typeof m.phoneme === 'string' &&
    m.phoneme.length > 0
  );

  if (validMappings.length === 0) {
    log.warn(
      `tracks.sampler[${bankData.bankIndex}].phonemePainter.mapping`,
      `Phoneme painter enabled but no valid mappings for bank ${bankData.bankIndex}`,
    );
    return null;
  }

  return {
    enabled: true,
    text: config.text,
    phonemes: config.phonemes,
    mapping: validMappings
  };
}

function validateHarmonizerVoices(voices: number): 2 | 3 | 4 {
  if (voices === 2 || voices === 3 || voices === 4) {
    return voices;
  }
  return 3; // Default to 3 voices
}
