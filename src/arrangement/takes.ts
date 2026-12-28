/**
 * Takes and comps in an audio clip (#1812, song v8): pure functions.
 *
 * A clip holds its takes, and a comp that says from which step on which take
 * plays. Neither cuts any audio: a take is a piece of media, the step it is
 * anchored at and the source frame that sounds there. Comp entries and take
 * anchors count from the clip's anchor (`offsetSteps` before its left edge), so
 * trimming, moving or splitting a clip leaves both as they are.
 *
 * `playedClips` is what everything that sounds or draws a clip reads: the live
 * player, the offline render behind exports and stems, and the waveform.
 */
import type { Arrangement, AudioClip, AudioTake, AudioTrackKey } from '@/types/song';
import { clipEnd, isAudioClip, newClipId, placeClip } from './model';
import { tidyComp, withTakes } from './takeFields';

/** A stretch of a comped clip that one take plays. */
export interface CompPart {
    /** The clip's edges, where its fades and its declicks belong. */
    clipStart: number;
    clipEnd: number;
    clipId: string;
    /** Another take plays up to the part's start / on from its end: they are crossfaded. */
    joinIn: boolean;
    joinOut: boolean;
}

/** An audio clip as it sounds: one source, from `startStep` for `lengthSteps`. */
export interface PlayedClip extends AudioClip {
    /** Set when the clip has takes. */
    part?: CompPart;
}

export interface CompSpan {
    from: number;
    to: number;
    take: string;
}

const anchorOf = (clip: AudioClip) => clip.startStep - (clip.offsetSteps ?? 0);

/** The clip's comp in song steps, cut to the clip. Empty for a clip without takes. */
export function compSpans(clip: AudioClip): CompSpan[] {
    const { takes, comp } = clip;
    if (!takes?.length) return [];
    const anchor = anchorOf(clip);
    const end = clipEnd(clip);
    const entries = comp?.length ? comp : [{ fromStep: 0, take: takes[0].id }];
    const spans: CompSpan[] = [];
    entries.forEach((entry, i) => {
        const from = i === 0 ? clip.startStep : Math.max(clip.startStep, anchor + entry.fromStep);
        const to = i + 1 < entries.length ? Math.min(end, anchor + entries[i + 1].fromStep) : end;
        if (to > from) spans.push({ from, to, take: entry.take });
    });
    return spans;
}

/** What sounds of one audio clip: itself, or a part per comp span. */
export function clipParts(clip: AudioClip): PlayedClip[] {
    if (!clip.takes?.length) return [clip];
    const takes = new Map(clip.takes.map((t) => [t.id, t]));
    const anchor = anchorOf(clip);
    const spans = compSpans(clip);
    return spans.flatMap((span, i): PlayedClip[] => {
        const take = takes.get(span.take);
        if (!take) return [];
        const { takes: _takes, comp: _comp, ...rest } = clip;
        return [{
            ...rest,
            id: `${clip.id}/${i}`,
            mediaId: take.mediaId,
            offsetFrames: take.offsetFrames,
            startStep: span.from,
            lengthSteps: span.to - span.from,
            // Negative where the take is played from before its anchor.
            offsetSteps: span.from - (anchor + take.atStep),
            part: {
                clipStart: clip.startStep, clipEnd: clipEnd(clip), clipId: clip.id,
                joinIn: i > 0, joinOut: i < spans.length - 1,
            },
        }];
    });
}

// Arrangements are immutable: what sounds is worked out once per value.
const playedCache = new WeakMap<Arrangement, PlayedClip[]>();

/** Every audio clip of the arrangement as it sounds, comps resolved. */
export function playedClips(arrangement: Arrangement): PlayedClip[] {
    let parts = playedCache.get(arrangement);
    if (!parts) {
        parts = arrangement.clips.filter(isAudioClip).flatMap(clipParts);
        playedCache.set(arrangement, parts);
    }
    return parts;
}

/** The comp with `take` playing song steps `[from, to)`: what a swipe over a take lane does. */
export function compTake(clip: AudioClip, take: string, from: number, to: number): AudioClip {
    const a = Math.max(clip.startStep, Math.round(from));
    const b = Math.min(clipEnd(clip), Math.round(to));
    if (b <= a || !clip.takes?.some((t) => t.id === take)) return clip;
    const spans = compSpans(clip);
    const cut = [
        ...spans.flatMap((s) => (s.from < a ? [{ ...s, to: Math.min(s.to, a) }] : [])),
        { from: a, to: b, take },
        ...spans.flatMap((s) => (s.to > b ? [{ ...s, from: Math.max(s.from, b) }] : [])),
    ];
    const anchor = anchorOf(clip);
    const comp = tidyComp(cut.map((s) => ({ fromStep: s.from - anchor, take: s.take })));
    return withTakes(clip, clip.takes, comp);
}

/** Without `take`: where it played, the take that played before it goes on (or the next one starts earlier). Null when it was the last. */
export function removeTake(clip: AudioClip, take: string): AudioClip | null {
    const takes = clip.takes?.filter((t) => t.id !== take) ?? [];
    if (takes.length === 0) return null;
    if (takes.length === clip.takes?.length) return clip;
    const comp = tidyComp((clip.comp ?? []).filter((e) => e.take !== take));
    return withTakes(clip, takes, comp.length ? comp : [{ fromStep: 0, take: takes[takes.length - 1].id }]);
}

/** `edit` applied to one audio clip; null deletes it. The same arrangement when nothing changes. */
export function editTakes(arrangement: Arrangement, id: string, edit: (clip: AudioClip) => AudioClip | null): Arrangement {
    const clip = arrangement.clips.find((c) => c.id === id);
    if (!clip || !isAudioClip(clip)) return arrangement;
    const next = edit(clip);
    if (next === clip) return arrangement;
    return { ...arrangement, clips: arrangement.clips.flatMap((c) => (c !== clip ? [c] : next ? [next] : [])) };
}

/** A recorded pass, ready to go on the timeline. `offsetFrames` sounds at `startStep`. */
export interface NewTake {
    id: string;
    mediaId: string;
    offsetFrames: number;
    startStep: number;
    endStep: number;
}

const takeNumber = (take: AudioTake) => Number(/^Take (\d+)$/.exec(take.name)?.[1] ?? 0);

/** A clip without takes, as the clip whose first take is what it plays. */
function stacked(clip: AudioClip): AudioClip {
    if (clip.takes?.length) return clip;
    const take: AudioTake = { id: 'take-0', name: 'Take 1', mediaId: clip.mediaId, atStep: 0, offsetFrames: clip.offsetFrames };
    return { ...clip, takes: [take], comp: [{ fromStep: 0, take: take.id }] };
}

/** The clip with its left edge at `startStep`, further left than it was: every step count moves along. */
function extendLeft(clip: AudioClip, startStep: number): AudioClip {
    const by = clip.startStep - startStep;
    if (by <= 0) return clip;
    const spare = clip.offsetSteps ?? 0;
    // Steps the clip already had to its left come back; only the rest moves the anchor.
    const shift = Math.max(0, by - spare);
    const next: AudioClip = { ...clip, startStep, lengthSteps: clip.lengthSteps + by, offsetSteps: Math.max(0, spare - by) };
    if (!next.offsetSteps) delete next.offsetSteps;
    if (shift === 0) return next;
    return {
        ...next,
        takes: clip.takes?.map((t) => ({ ...t, atStep: t.atStep + shift })),
        comp: tidyComp((clip.comp ?? []).map((e, i) => ({ ...e, fromStep: i === 0 ? 0 : e.fromStep + shift }))),
    };
}

/**
 * Put a recording's passes on `track`: one clip, a take per pass, the pass
 * `chosen` playing.
 *
 * Over exactly one clip the passes join its takes, the clip grows to cover both,
 * and the new take plays where it was recorded. Over several clips it is a clip
 * of its own that wins the overlap, like any clip placed there.
 */
export function placeTakes(
    arrangement: Arrangement,
    track: AudioTrackKey,
    passes: readonly NewTake[],
    chosen = passes.length - 1,
): { arrangement: Arrangement; clipId: string } {
    const start = Math.min(...passes.map((p) => p.startStep));
    const end = Math.max(...passes.map((p) => p.endStep));
    const under = arrangement.clips.filter((c): c is AudioClip =>
        isAudioClip(c) && c.track === track && c.startStep < end && clipEnd(c) > start);
    const target = under.length === 1 && under[0].warp === 'off' ? under[0] : null;

    let clip: AudioClip;
    if (target) {
        clip = extendLeft(stacked(target), start);
        clip = { ...clip, lengthSteps: Math.max(clipEnd(clip), end) - clip.startStep };
        if (clip.lengthSteps !== clipEnd(target) - clip.startStep) delete clip.fadeOutFrames;
        if (clip.startStep !== target.startStep) delete clip.fadeInFrames;
    } else {
        clip = {
            kind: 'audio', id: newClipId(arrangement), track, mediaId: passes[0].mediaId,
            startStep: start, lengthSteps: end - start, offsetFrames: passes[0].offsetFrames, gainDb: 0, warp: 'off',
        };
    }
    const anchor = anchorOf(clip);
    let n = Math.max(0, ...(clip.takes ?? []).map(takeNumber));
    const added = passes.map((p): AudioTake => ({
        id: p.id, name: `Take ${++n}`, mediaId: p.mediaId, atStep: p.startStep - anchor, offsetFrames: p.offsetFrames,
    }));
    const pass = passes[chosen];
    clip = withTakes(clip, [...(clip.takes ?? []), ...added], clip.comp ?? [{ fromStep: 0, take: added[chosen].id }]);
    clip = compTake(clip, added[chosen].id, pass.startStep, pass.endStep);
    return { arrangement: placeClip(arrangement, clip), clipId: clip.id };
}
