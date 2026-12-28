/**
 * The rows of the audio lanes (#1812 P4): each track's own, and under it a lane
 * per take when a clip on it has several. Which clip or take is drawn in which
 * row, for the lanes (`TakeLanes.tsx`) and the waveform canvas alike.
 */
import type { AudioClip, AudioTake, AudioTrack } from '@/types/song';
import { clipParts, compSpans } from '@/arrangement/takes';
import type { WaveClip } from './waveformScene';

export type ClipsByTrack = ReadonlyMap<string, readonly AudioClip[]>;

/** Take lanes `clips` need: none until one has something to choose from. */
export function takeLaneCount(clips: readonly AudioClip[] | undefined): number {
    const most = Math.max(0, ...(clips ?? []).map((c) => c.takes?.length ?? 0));
    return most > 1 ? most : 0;
}

export const takeRowKey = (track: string, lane: number) => `${track}/${lane}`;

/** Row keys, top to bottom. */
export function audioRows(tracks: readonly AudioTrack[], clips: ClipsByTrack, collapsed: ReadonlySet<string>): string[] {
    return tracks.flatMap(({ id }) => [
        id, ...Array.from({ length: collapsed.has(id) ? 0 : takeLaneCount(clips.get(id)) }, (_, lane) => takeRowKey(id, lane)),
    ]);
}

/** One take over the whole clip, whether the comp uses it or not. */
function wholeTake(clip: AudioClip, take: AudioTake, lane: number): WaveClip {
    return {
        kind: 'audio', id: `${clip.id}:${take.id}`, track: clip.track, warp: clip.warp, gainDb: clip.gainDb,
        startStep: clip.startStep, lengthSteps: clip.lengthSteps, offsetSteps: (clip.offsetSteps ?? 0) - take.atStep,
        mediaId: take.mediaId, offsetFrames: take.offsetFrames,
        row: takeRowKey(clip.track, lane), dim: true,
    };
}

/** What the waveform canvas draws: the clips as they sound, and every take, bright where the comp plays it. */
export function waveClips(clips: ClipsByTrack, collapsed: ReadonlySet<string>): WaveClip[] {
    return [...clips].flatMap(([track, list]) => {
        const lanes = collapsed.has(track) ? 0 : takeLaneCount(list);
        return list.flatMap((clip): WaveClip[] => {
            const parts = clipParts(clip);
            if (lanes === 0 || !clip.takes) return parts;
            const spans = compSpans(clip);
            return [...parts, ...clip.takes.flatMap((take, lane) => {
                const whole = wholeTake(clip, take, lane);
                return [whole, ...spans.filter((s) => s.take === take.id).map((s): WaveClip => ({
                    ...whole, id: `${whole.id}@${s.from}`, dim: false,
                    startStep: s.from, lengthSteps: s.to - s.from, offsetSteps: (whole.offsetSteps ?? 0) + s.from - clip.startStep,
                }))];
            })];
        });
    });
}

/** The steps a swipe from `a` to `b` (unsnapped) covers inside the clip; null when it is empty. */
export function swipeRange(clip: AudioClip, a: number, b: number, unit: number): [number, number] | null {
    const end = clip.startStep + clip.lengthSteps;
    const from = Math.max(clip.startStep, Math.floor(Math.min(a, b) / unit) * unit);
    const to = Math.min(end, Math.ceil(Math.max(a, b) / unit) * unit);
    return to > from ? [from, to] : null;
}
