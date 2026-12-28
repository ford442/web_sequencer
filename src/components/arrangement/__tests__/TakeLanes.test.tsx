import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Arrangement, AudioClip } from '@/types/song';
import { compSpans, placeTakes } from '@/arrangement/takes';
import { TakeLanes } from '../TakeLanes';
import { audioRows, swipeRange, waveClips } from '../takeRows';

const MEDIA = 'a'.repeat(64);
const track = { id: 'audio-1', name: 'Vox', gainDb: 0, pan: 0 } as const;
const { arrangement } = placeTakes({ clips: [], lengthSteps: 64 }, 'audio-1', [1, 2, 3].map((n) => ({
    id: `t${n}`, mediaId: MEDIA, offsetFrames: n * 1000, startStep: 16, endStep: 32,
})));
const clip = arrangement.clips[0] as AudioClip;
const byTrack = new Map([['audio-1', [clip]]]);

function setup(range?: Arrangement['range']) {
    let now = arrangement;
    const onEdit = vi.fn((fn: (prev: Arrangement) => Arrangement) => { now = fn(now); });
    render(<TakeLanes track={track} clips={[clip]} rowHeight={34} headerWidth={92} laneWidth={640} pxPerStep={10} snap={4} range={range} onEdit={onEdit} />);
    return {
        onEdit,
        take: (n: number) => screen.getByRole('button', { name: new RegExp(`^Vox, Take ${n}\\.`) }),
        spans: () => now.clips.flatMap((c) => compSpans(c as AudioClip).map((s) => [s.from, s.to, s.take])),
        clip: () => now.clips[0] as AudioClip | undefined,
    };
}

describe('TakeLanes', () => {
    it('shows a lane per take and which one plays', () => {
        const { take } = setup();
        expect(document.querySelectorAll('[data-take-lane]')).toHaveLength(3);
        expect([1, 2, 3].map((n) => take(n).getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true']);
    });

    it('comps the swiped steps with one edit, on release', () => {
        const { take, onEdit, spans } = setup();
        fireEvent.pointerDown(take(1), { button: 0, pointerId: 1, clientX: 45 });
        fireEvent.pointerMove(take(1), { pointerId: 1, clientX: 70 });
        fireEvent.pointerMove(take(1), { pointerId: 1, clientX: 105 });
        expect(onEdit).not.toHaveBeenCalled();
        fireEvent.pointerUp(take(1), { pointerId: 1, clientX: 105 });
        expect(onEdit).toHaveBeenCalledOnce();
        expect(spans()).toEqual([[16, 20, 't3'], [20, 28, 't1'], [28, 32, 't3']]);
    });

    it('does nothing on a click', () => {
        const { take, onEdit } = setup();
        fireEvent.pointerDown(take(1), { button: 0, pointerId: 1, clientX: 45 });
        fireEvent.pointerUp(take(1), { pointerId: 1, clientX: 46 });
        expect(onEdit).not.toHaveBeenCalled();
    });

    it('comps from the keyboard: the whole take, or the loop range', () => {
        const { take, spans } = setup({ startStep: 20, endStep: 24, mode: 'loop' });
        fireEvent.keyDown(take(2), { key: 'Enter', shiftKey: true });
        expect(spans()).toEqual([[16, 20, 't3'], [20, 24, 't2'], [24, 32, 't3']]);
        fireEvent.keyDown(take(1), { key: 'Enter' });
        expect(spans()).toEqual([[16, 32, 't1']]);
    });

    it('deletes a take', () => {
        const { take, clip: now } = setup();
        fireEvent.click(screen.getByRole('button', { name: 'Delete Take 3' }));
        expect(now()?.takes?.map((t) => t.id)).toEqual(['t1', 't2']);
        fireEvent.keyDown(take(2), { key: 'Delete' });
        expect(now()?.takes?.map((t) => t.id)).toEqual(['t1']);
        fireEvent.keyDown(take(1), { key: 'Delete' });
        expect(now()).toBeUndefined();
    });
});

describe('takeRows', () => {
    it('adds a row per take, unless they are folded or there is only one', () => {
        expect(audioRows([track], byTrack, new Set())).toEqual(['audio-1', 'audio-1/0', 'audio-1/1', 'audio-1/2']);
        expect(audioRows([track], byTrack, new Set(['audio-1']))).toEqual(['audio-1']);
        const single = new Map([['audio-1', [{ ...clip, takes: clip.takes?.slice(0, 1) }]]]);
        expect(audioRows([track], single, new Set())).toEqual(['audio-1']);
    });

    it('draws every take whole and dim, and bright where it plays', () => {
        const rows = waveClips(byTrack, new Set()).map((c) => [c.row, c.dim, c.startStep, c.offsetFrames]);
        expect(rows).toEqual([
            [undefined, undefined, 16, 3000],
            ['audio-1/0', true, 16, 1000], ['audio-1/1', true, 16, 2000],
            ['audio-1/2', true, 16, 3000], ['audio-1/2', false, 16, 3000],
        ]);
        expect(waveClips(byTrack, new Set(['audio-1']))).toHaveLength(1);
    });

    it('snaps a swipe outwards and keeps it inside the clip', () => {
        expect(swipeRange(clip, 21, 25, 4)).toEqual([20, 28]);
        expect(swipeRange(clip, 25, 2, 4)).toEqual([16, 28]);
        expect(swipeRange(clip, 40, 50, 4)).toBeNull();
    });
});
