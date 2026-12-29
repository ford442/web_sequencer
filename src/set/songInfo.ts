/** A saved song → what a set has to know about it (`SongInfo`). */
import type { SavedSongData, TrackKey } from '@/types';
import { DEFAULT_TEMPO } from '@/constants';
import { lastClipEnd, normalizeArrangement, songStructureToArrangement } from '@/arrangement/model';
import { createTempoMap, STEPS_PER_BEAT } from '@/arrangement/tempoMap';
import { resolveSongMeter } from '@/utils/songMeter';
import type { SongInfo } from './setModel';

/**
 * Lengths as the offline render has them: the arrangement up to the end of its
 * last clip, or one pass of the pattern when the song has no clips. Bars and
 * seconds come from the song's tempo map (#1828), which only an arrangement has.
 */
export function songInfo(song: SavedSongData): SongInfo {
    const meter = resolveSongMeter(song);
    // Songs saved before v5 have Song Mode rows only, as in `normalizeLoadedSong`.
    const arrangement = normalizeArrangement(song.arrangement)
        ?? (Array.isArray(song.songStructure)
            ? songStructureToArrangement(song.songStructure as Partial<Record<TrackKey, unknown>>[], meter.stepCount)
            : null);
    const played = arrangement ? lastClipEnd(arrangement) : 0;
    const tempo = song.tempo > 0 ? song.tempo : DEFAULT_TEMPO;
    const map = createTempoMap({ tempo, timeSignature: meter.timeSignature, tempoMap: played ? song.tempoMap : undefined });
    const barLine = (bar: number) => map.barStartStep(bar) / STEPS_PER_BEAT;
    return {
        bars: map.gridAt((played || meter.stepCount) - 1).bar + 1,
        seconds: (from, to) => map.beatToSeconds(barLine(to)) - map.beatToSeconds(barLine(from)),
        tempo: map.bpmAt(0),
        tempoChanges: map.hasTempoEvents,
    };
}
