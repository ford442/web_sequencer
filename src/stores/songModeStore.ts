/** Whether PLAY plays the arrangement and not a pattern, for code outside React. `useSongModeState` owns it. */
import { createValueStore } from './valueStore';

export const songModeStore = createValueStore(false);
