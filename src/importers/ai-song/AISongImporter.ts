/**
 * AI song import, front door: validate → convert → (optionally) upload.
 *
 * The steps live next door: `types.ts` validates, `convert/` turns the song
 * into store edits (`convert/storeEdits.ts` is the pure entry point) and
 * `cloudUpload.ts` stores it. Vocals are generated after the import, by the
 * modal, from the phrases the song carries (`ttsPhrases.ts`).
 */

import type { SavedSongData } from '../../types';
import { generateLaneId } from '../../stores/automationStore';
import type { AISongMetadata, AISongUploadOptions } from '../../services/AISongStorage';
import { checkDuplicate, uploadToCloud } from './cloudUpload';
import { ConversionLog } from './convert/conversionLog';
import { convertAutomation } from './convert/convertAutomation';
import { convertHarmonizer, convertPhonemePainter } from './convert/ignoredFeatures';
import { aiSongToStoreEdits } from './convert/storeEdits';
import { validateAISongData } from './types';
import type {
  AIHarmonizerConfig, AIImportResultType, AIInterpolationMode, AIPhonemePainterConfig,
  AISamplerBankData, AISongData, AITrackData, AIUploadResultType,
} from './types';

export * from './convert/defaults';

/** Options for {@link AISongImporter.convert}. */
export interface AIImportOptions {
  /**
   * Fail with a `VALIDATION_ERROR` on the first warning instead of importing
   * with it: a dropped note, a lane nothing plays, an ignored harmonizer. For
   * a caller that cannot hear the result (the headless render CLI, an agent).
   * The error's `field` is the path of the offending input.
   */
  strict?: boolean;
}

/**
 * AI Song Importer
 * 
 * Usage:
 * ```typescript
 * const importer = new AISongImporter();
 * const result = importer.convert(aiSongData);
 * if (result.success) {
 *   loadSong(result.song);
 * }
 * ```
 */
export class AISongImporter {
  private log = new ConversionLog();

  /**
   * Main entry point: convert AISongData to SavedSongData
   * 
   * @param aiSong - The AI-generated song data
   * @returns AIImportResultType with converted song or error details
   */
  convert(aiSong: AISongData, options: AIImportOptions = {}): AIImportResultType {
    this.log = new ConversionLog();

    // Validate input
    const validation = validateAISongData(aiSong);
    if (!validation.valid) {
      return { success: false, error: validation.error };
    }

    const result = this.convertValidated(aiSong);
    const { warnings, warningFields } = this.log;
    if (options.strict && result.success && warnings.length > 0) {
      const extra = warnings.length - 1;
      return {
        success: false,
        error: {
          type: 'VALIDATION_ERROR',
          field: warningFields[0],
          message: extra > 0
            ? `${warnings[0]} (and ${extra} more warning${extra === 1 ? '' : 's'}: ${warningFields.slice(1).join(', ')})`
            : warnings[0],
        },
      };
    }
    return result;
  }

  private convertValidated(aiSong: AISongData): AIImportResultType {
    try {
      return { success: true, ...aiSongToStoreEdits(aiSong, { log: this.log, newLaneId: generateLaneId }) };
    } catch (error) {
      return {
        success: false,
        error: {
          type: 'CONVERSION_ERROR',
          track: 'unknown',
          details: error instanceof Error ? error.message : 'Unknown conversion error'
        }
      };
    }
  }

  /** The song's own lanes in the legacy per-knob shape, values normalised to 0-1. */
  convertAutomation(aiSong: AISongData): ReturnType<typeof convertAutomation> {
    return convertAutomation(this.log, aiSong);
  }

  /**
   * Get automation summary for display purposes.
   * Returns a human-readable summary of automation lanes.
   * 
   * @param aiSong - The AI song data
   * @returns Summary object with lane count and details
   */
  getAutomationSummary(aiSong: AISongData): {
    laneCount: number;
    lanes: Array<{
      target: string;
      parameter: string;
      pointCount: number;
      interpolation: AIInterpolationMode;
    }>;
  } {
    if (!aiSong.automation) {
      return { laneCount: 0, lanes: [] };
    }

    return {
      laneCount: aiSong.automation.length,
      lanes: aiSong.automation.map(lane => ({
        target: lane.target,
        parameter: lane.parameter,
        pointCount: lane.steps.filter(s => s !== null).length,
        interpolation: lane.interpolation || 'step'
      }))
    };
  }

  convertHarmonizer(trackData: AITrackData): AIHarmonizerConfig | null {
    return convertHarmonizer(trackData);
  }

  convertPhonemePainter(bankData: AISamplerBankData): AIPhonemePainterConfig | null {
    return convertPhonemePainter(this.log, bankData);
  }

  /**
   * Upload AI song to Hugging Face storage using AISongStorage
   * 
   * @param aiSong - Original AI song data
   * @param hyphonSong - Converted Hyphon song data
   * @param options - Optional upload options (folder, tags)
   * @returns AIUploadResultType with upload metadata or error
   * 
   * @example
   * ```typescript
   * const result = await importer.uploadToCloud(aiData, hyphonSong, {
   *   folder: 'my-songs',
   *   tags: ['funky', 'bass']
   * });
   * 
   * if (result.success) {
   *   console.log('Uploaded:', result.publicUrl);
   * } else {
   *   console.error('Upload failed:', result.error);
   *   if (result.error.storageError?.retryable) {
   *     // Can retry
   *   }
   * }
   * ```
   */
  uploadToCloud(aiSong: AISongData, hyphonSong: SavedSongData, options?: AISongUploadOptions): Promise<AIUploadResultType> {
    return uploadToCloud(aiSong, hyphonSong, options);
  }

  /**
   * Check for duplicate songs before uploading
   * 
   * @param aiSong - AI song data to check
   * @returns Whether a duplicate exists and its ID
   * 
   * @example
   * ```typescript
   * const duplicate = await importer.checkDuplicate(aiSong);
   * if (duplicate.exists) {
   *   // Prompt user to overwrite or create new version
   * }
   * ```
   */
  checkDuplicate(aiSong: AISongData): Promise<{ exists: boolean; id?: string; song?: AISongMetadata }> {
    return checkDuplicate(aiSong);
  }

  /** Get import warnings from the last conversion */
  getWarnings(): string[] {
    return [...this.log.warnings];
  }

  /** Get mapped params from the last conversion */
  getMappedParams(): Array<{ source: string; target: string; value: unknown }> {
    return [...this.log.mappedParams];
  }
}

/**
 * Convenience function for direct conversion
 * 
 * @param aiSong - AI-generated song data
 * @returns Conversion result with Hyphon song or error
 * 
 * @example
 * ```typescript
 * const result = convertAISong(aiData);
 * if (result.success) {
 *   loadSong(result.song);
 * }
 * ```
 */
export function convertAISong(aiSong: AISongData, options?: AIImportOptions): AIImportResultType {
  const importer = new AISongImporter();
  return importer.convert(aiSong, options);
}

/**
 * Parse and validate JSON string
 * 
 * @param jsonString - JSON string to parse
 * @returns Parse result with AISongData or error message
 * 
 * @example
 * ```typescript
 * const parsed = parseAISongJSON(jsonString);
 * if (parsed.success) {
 *   const result = convertAISong(parsed.data);
 * }
 * ```
 */
export function parseAISongJSON(jsonString: string): { 
  success: true; 
  data: AISongData 
} | { 
  success: false; 
  error: string 
} {
  try {
    const parsed = JSON.parse(jsonString) as AISongData;
    return { success: true, data: parsed };
  } catch (error) {
    return { 
      success: false, 
      error: `Invalid JSON: ${error instanceof Error ? error.message : 'Parse error'}` 
    };
  }
}

/**
 * Upload AI song directly without conversion
 * 
 * @param aiSong - Original AI song data
 * @param hyphonSong - Converted Hyphon song data
 * @param options - Upload options
 * @returns Upload result with metadata
 * 
 * @example
 * ```typescript
 * const result = await uploadAISong(aiData, hyphonData);
 * if (result.success) {
 *   console.log('Public URL:', result.publicUrl);
 * }
 * ```
 */
export async function uploadAISong(
  aiSong: AISongData,
  hyphonSong: SavedSongData,
  options?: AISongUploadOptions
): Promise<AIUploadResultType> {
  return uploadToCloud(aiSong, hyphonSong, options);
}

export default AISongImporter;
