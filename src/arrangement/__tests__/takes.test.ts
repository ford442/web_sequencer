import { describe, expect, it } from 'vitest';
import type { Arrangement, AudioClip } from '@/types/song';
import { normalizeArrangement, placeClip, splitClip, updateClip } from '../model';
import { referencedMedia } from '../audioTracks';
import { setArrangementRange } from '../range';
import { nextSongStep, songRunStart, songStepOfRun, songWrapAt } from '../songPosition';
import { clipParts, compSpans, compTake, placeTakes, playedClips, removeTake, type NewTake } from '../takes';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const empty: Arrangement = { clips: [], lengthSteps: 64 };
const pass = (n: number, startStep = 16, endStep = 32, mediaId = A): NewTake => ({
    id: `take-${n}`, mediaId, offsetFrames: 1000 * n, startStep, endStep,
});
const three = placeTakes(empty, 'audio-1', [pass(1), pass(2), pass(3)], 1);
const clipOf = (a: Arrangement) => a.clips[0] as AudioClip;
const spans = (clip: AudioClip) => compSpans(clip).map((s) => [s.from, s.to, s.take]);

describe('placeTakes', () => {
    it('makes one clip of the passes, the chosen one playing', () => {
        const clip = clipOf(three.arrangement);
        expect(three.arrangement.clips).toHaveLength(1);
        expect(three.clipId).toBe(clip.id);
        expect(clip).toMatchObject({ kind: 'audio', track: 'audio-1', startStep: 16, lengthSteps: 16, warp: 'off' });
        expect(clip.takes?.map((t) => [t.name, t.offsetFrames])).toEqual([['Take 1', 1000], ['Take 2', 2000], ['Take 3', 3000]]);
        expect(spans(clip)).toEqual([[16, 32, 'take-2']]);
    });

    it('stacks onto the clip that is there: it grows, the old take stays, the new one plays where it was recorded', () => {
        const imported = placeClip(empty, {
            kind: 'audio', id: 'clip-1', track: 'audio-1', mediaId: B, startStep: 24, lengthSteps: 16, offsetFrames: 500, gainDb: -3, warp: 'off',
        });
        const { arrangement } = placeTakes(imported, 'audio-1', [pass(1)]);
        const clip = clipOf(arrangement);
        expect(arrangement.clips).toHaveLength(1);
        expect(clip).toMatchObject({ id: 'clip-1', startStep: 16, lengthSteps: 24, gainDb: -3 });
        expect(clip.takes).toHaveLength(2);
        expect(spans(clip)).toEqual([[16, 32, 'take-1'], [32, 40, 'take-0']]);
        // The old audio still sounds where it did: frame 500 on step 24.
        const old = clipParts(clip)[1];
        expect([old.mediaId, old.offsetFrames, old.startStep, old.offsetSteps]).toEqual([B, 500, 32, 8]);
    });

    it('is a clip of its own over several, and leaves other tracks alone', () => {
        const one = placeTakes(empty, 'audio-1', [pass(1, 0, 20)]).arrangement;
        const two = placeTakes(one, 'audio-1', [pass(2, 20, 40)]).arrangement;
        const other = placeTakes(two, 'audio-2', [pass(3, 0, 40)]).arrangement;
        const { arrangement } = placeTakes(other, 'audio-1', [pass(4, 10, 30)]);
        expect(arrangement.clips.filter((c) => c.track === 'audio-1').map((c) => [c.startStep, c.lengthSteps])).toEqual([[0, 10], [10, 20], [30, 10]]);
        expect(arrangement.clips.filter((c) => c.track === 'audio-2')).toHaveLength(1);
    });
});

describe('comping', () => {
    it('gives a swiped range to a take and keeps the rest', () => {
        let clip = clipOf(three.arrangement);
        clip = compTake(clip, 'take-1', 20, 24);
        expect(spans(clip)).toEqual([[16, 20, 'take-2'], [20, 24, 'take-1'], [24, 32, 'take-2']]);
        clip = compTake(clip, 'take-3', 0, 22);
        expect(spans(clip)).toEqual([[16, 22, 'take-3'], [22, 24, 'take-1'], [24, 32, 'take-2']]);
        expect(spans(compTake(clip, 'take-2', 16, 32))).toEqual([[16, 32, 'take-2']]);
        expect(compTake(clip, 'nobody', 16, 32)).toBe(clip);
    });

    it('plays the parts joined inside the clip only', () => {
        const parts = clipParts(compTake(clipOf(three.arrangement), 'take-1', 20, 24));
        expect(parts.map((p) => [p.startStep, p.lengthSteps, p.offsetFrames, p.offsetSteps, p.part?.joinIn, p.part?.joinOut])).toEqual([
            [16, 4, 2000, 0, false, true], [20, 4, 1000, 4, true, true], [24, 8, 2000, 8, true, false],
        ]);
    });

    it('survives a split, a head trim and a move', () => {
        const comped = compTake(clipOf(three.arrangement), 'take-1', 20, 24);
        const base = placeClip(empty, comped);
        const split = splitClip(base, comped.id, 22).arrangement;
        expect(playedClips(split).map((p) => [p.startStep, p.lengthSteps, p.offsetFrames])).toEqual([[16, 4, 2000], [20, 2, 1000], [22, 2, 1000], [24, 8, 2000]]);
        // Two clips now: no crossfade at the cut.
        expect(playedClips(split)[2].part).toMatchObject({ joinIn: false, joinOut: true });
        const moved = updateClip(base, comped.id, { startStep: 0 });
        expect(playedClips(moved).map((p) => [p.startStep, p.offsetFrames, p.offsetSteps])).toEqual([[0, 2000, 0], [4, 1000, 4], [8, 2000, 8]]);
    });

    it('slips every take together, no further than the first one begins', () => {
        const slipped = updateClip(three.arrangement, three.clipId, { offsetFrames: 1500 });
        expect(clipOf(slipped).takes?.map((t) => t.offsetFrames)).toEqual([1500, 2500, 3500]);
        const back = updateClip(three.arrangement, three.clipId, { offsetFrames: -400 });
        expect(clipOf(back).takes?.map((t) => t.offsetFrames)).toEqual([0, 1000, 2000]);
    });

    it('deletes a take: the one before it goes on', () => {
        const comped = compTake(clipOf(three.arrangement), 'take-1', 20, 24);
        expect(spans(removeTake(comped, 'take-1') as AudioClip)).toEqual([[16, 32, 'take-2']]);
        const first = removeTake(compTake(comped, 'take-3', 16, 20), 'take-3') as AudioClip;
        expect(spans(first)).toEqual([[16, 24, 'take-1'], [24, 32, 'take-2']]);
        const last = removeTake(removeTake(removeTake(comped, 'take-1') as AudioClip, 'take-2') as AudioClip, 'take-3');
        expect(last).toBeNull();
    });

    it('keeps every take of a song: referenced media, save and load', () => {
        const mixed = placeTakes(three.arrangement, 'audio-1', [pass(4, 16, 32, B)]).arrangement;
        expect([...referencedMedia(mixed)].sort()).toEqual([A, B]);
        const ranged = setArrangementRange(mixed, { startStep: 16, endStep: 32, mode: 'loop' });
        expect(normalizeArrangement(JSON.parse(JSON.stringify(ranged)))).toEqual(ranged);
    });

    it('drops broken takes and comps on load', () => {
        const clip = clipOf(three.arrangement);
        const raw = {
            clips: [{ ...clip, takes: [null, { id: 'x' }, ...(clip.takes ?? []), clip.takes?.[0]], comp: [{ fromStep: 8, take: 'gone' }, { fromStep: 4, take: 'take-3' }, 7] }],
            lengthSteps: 64, range: { startStep: 9, endStep: 3, mode: 'loop' },
        };
        const loaded = normalizeArrangement(raw) as Arrangement;
        expect(clipOf(loaded).takes).toEqual(clip.takes);
        expect(clipOf(loaded).comp).toEqual([{ fromStep: 0, take: 'take-3' }]);
        expect(loaded.range).toBeUndefined();
    });
});

describe('song position', () => {
    const at = (mode: 'off' | 'loop' | 'punch', startStep = 16, endStep = 32) => setArrangementRange(empty, { startStep, endStep, mode });
    const walk = (a: Arrangement, from: number, n: number, open = false) => {
        const seen = [from];
        while (seen.length < n) seen.push(nextSongStep(seen[seen.length - 1], songWrapAt(a, seen[seen.length - 1], open)));
        return seen;
    };

    it('wraps at the loop braces, at the song end past them, and never while an open recording runs', () => {
        expect(walk(at('loop'), 30, 4)).toEqual([30, 31, 16, 17]);
        expect(walk(at('loop'), 62, 4)).toEqual([62, 63, 0, 1]);
        expect(walk(at('punch'), 62, 4)).toEqual([62, 63, 0, 1]);
        expect(walk(at('off'), 62, 4, true)).toEqual([62, 63, 64, 65]);
        expect(walk(at('loop'), 30, 4, true)).toEqual([30, 31, 16, 17]);
    });

    it('finds the same position from the run count as by stepping there', () => {
        const loop = at('loop');
        walk(loop, 16, 60).forEach((pos, i) => expect(songStepOfRun(loop, 16 + i)).toBe(pos));
        walk(loop, 0, 60).forEach((pos, i) => expect(songStepOfRun(loop, i)).toBe(pos));
        walk(empty, 0, 200).forEach((pos, i) => expect(songStepOfRun(empty, i)).toBe(pos));
    });

    it('starts at the loop, or a pre-roll ahead of a punch-in', () => {
        const options = { punchIn: true, countInBars: 2, stepsPerBar: 16 };
        expect(songRunStart(at('loop'), options)).toEqual({ absStep: 16, countInBars: 2 });
        expect(songRunStart(at('punch', 64, 80), options)).toEqual({ absStep: 32, countInBars: 0 });
        expect(songRunStart(at('punch', 16, 32), options)).toEqual({ absStep: 0, countInBars: 1 });
        expect(songRunStart(at('punch', 64, 80), { ...options, countInBars: 0 })).toEqual({ absStep: 48, countInBars: 0 });
        expect(songRunStart(at('punch', 64, 80), { ...options, punchIn: false })).toEqual({ absStep: 0, countInBars: 2 });
    });
});
