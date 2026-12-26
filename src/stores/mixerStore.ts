/**
 * The song's mixer strips (`SavedSongData.mixer`, v7, #1796): fader, pan, EQ,
 * sends, mute and solo of every channel, bound to the project doc
 * (`collab/appBindings.ts`) and played by `audio/mixer/MixerHost.ts`. Mute and solo are
 * read on the audio path through `trackMuteSoloStore`.
 */

import { NEUTRAL_MIXER, withStrip, type MixerStripPatch } from '../audio/mixer/model';
import type { MixTrackKey, SongMixer } from '../types/song';
import { createValueStore } from './valueStore';

export const mixerStore = createValueStore<SongMixer>(NEUTRAL_MIXER);

/** Edit one strip. A no-op when nothing changes. */
export function setMixerStrip(track: MixTrackKey, patch: MixerStripPatch): void {
    mixerStore.set((mixer) => withStrip(mixer, track, patch));
}
