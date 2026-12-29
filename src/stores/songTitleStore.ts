/**
 * What the loaded song is called, for the OS media panel; '' when nothing named
 * it. Set by whatever loads a song. Machine-local: not part of the song file.
 */
import { createValueStore } from './valueStore';

export const songTitleStore = createValueStore('');
