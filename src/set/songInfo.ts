/** A saved song → what a set has to know about it (`SongInfo`). */
import type { SavedSongData, TrackKey } from '@/types';
import { DEFAULT_TEMPO } from '@/constants';
import { lastClipEnd, normalizeArrangement, songStructureToArrangement } from '@/arrangement/model';
import { resolveSongMeter, transportGrid } from '@/utils/songMeter';
import { timelineDurationSeconds } from '@/utils/songTimeline';
import type { SongInfo } from './setModel';

/**
 * Lengths as the offline render has them: the arrangement up to the end of its
 * last clip, or one pass of the pattern when the song has no clips.
 */
export function songInfo(song: SavedSongData): SongInfo {
    const meter = resolveSongMeter(song);
    const { stepsPerBar } = transportGrid(meter);
    // Songs saved before v5 have Song Mode rows only, as in `normalizeLoadedSong`.
    const arrangement = normalizeArrangement(song.arrangement)
        ?? (Array.isArray(song.songStructure)
            ? songStructureToArrangement(song.songStructure as Partial<Record<TrackKey, unknown>>[], meter.stepCount)
            : null);
    const steps = (arrangement && lastClipEnd(arrangement)) || meter.stepCount;
    const tempo = song.tempo > 0 ? song.tempo : DEFAULT_TEMPO;
    return { bars: Math.ceil(steps / stepsPerBar), barSeconds: timelineDurationSeconds(stepsPerBar, tempo), tempo };
}
