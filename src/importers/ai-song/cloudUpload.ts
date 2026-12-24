/** Storing an imported song in the cloud library (`AISongStorage`). */

import { log } from '@/utils/log';
import type { SavedSongData } from '../../types';
import { AISongStorage, type AISongMetadata, type AISongUploadOptions } from '../../services/AISongStorage';
import type { AISongData, AIUploadResultType } from './types';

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
export async function uploadToCloud(
  aiSong: AISongData,
  hyphonSong: SavedSongData,
  options?: AISongUploadOptions
): Promise<AIUploadResultType> {
  log.debug('[AISongImporter] Uploading to cloud storage...');
  
  const result = await AISongStorage.uploadAISong(aiSong, hyphonSong, options);
  
  if (!result.success || !result.data) {
    console.error('[AISongImporter] Upload failed:', result.error);
    return {
      success: false,
      error: {
        type: 'STORAGE_ERROR',
        message: result.error?.message || 'Upload failed',
        storageError: result.error
      }
    };
  }
  
  log.debug('[AISongImporter] Upload successful:', result.data.id);
  
  // Fetch metadata for the uploaded song
  const metadataResult = await AISongStorage.getAISong(result.data.id);
  
  return {
    success: true,
    id: result.data.id,
    url: result.data.url,
    publicUrl: result.data.publicUrl,
    timestamp: result.data.timestamp,
    version: result.data.version,
    generator: result.data.generator,
    metadata: metadataResult.success && metadataResult.data 
      ? metadataResult.data.metadata 
      : {
          id: result.data.id,
          name: aiSong.meta.title,
          author: aiSong.meta.author,
          date: result.data.timestamp,
          type: 'ai-generated',
          generator: result.data.generator,
          prompt: aiSong.meta.prompt,
          version: result.data.version,
          aiTags: [result.data.generator, 'ai-generated', ...(aiSong.meta.tags || [])]
        }
  };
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
export async function checkDuplicate(aiSong: AISongData): Promise<{ exists: boolean; id?: string; song?: AISongMetadata }> {
  const result = await AISongStorage.checkDuplicate(aiSong.meta.title, aiSong.meta.author);
  
  if (result.success && result.data) {
    return {
      exists: result.data.exists,
      id: result.data.id,
      song: result.data.song
    };
  }
  
  return { exists: false };
}
