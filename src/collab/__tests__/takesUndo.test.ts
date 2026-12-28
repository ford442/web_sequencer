/** Placing, comping and deleting takes on the app's real stores (#1812): one undo step each, and what a peer gets. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { liveProject } from '../liveProject';
import { startLiveProject, stopLiveProject } from '../liveProjectRuntime';
import { arrangementStore } from '@/stores/songRecordStore';
import { audioTrackStore } from '@/stores/audioTrackStore';
import { addAudioTrack, registerMedia } from '@/arrangement/audioTracks';
import { compTake, editTakes, placeTakes, removeTake } from '@/arrangement/takes';
import type { AudioClip } from '@/types';

const MEDIA = 'e'.repeat(64);
const clip = () => arrangementStore.getSnapshot().clips.find((c): c is AudioClip => c.kind === 'audio');
const labels = () => liveProject.getSnapshot().entries.map((e) => e.label);

beforeEach(() => {
    arrangementStore.reset();
    audioTrackStore.reset();
    startLiveProject();
});
afterEach(() => {
    stopLiveProject();
    arrangementStore.reset();
    audioTrackStore.reset();
});

function gesture(fn: () => void, label?: string): void {
    liveProject.beginGesture();
    liveProject.edit('human', fn, label);
}

function record(): void {
    gesture(() => {
        audioTrackStore.set(registerMedia(addAudioTrack(audioTrackStore.getSnapshot(), 'audio-1').state, MEDIA, {
            name: 'Audio 1 take 1–2', sampleRate: 48000, channels: 1, frames: 96000,
        }));
        arrangementStore.set((a) => placeTakes(a, 'audio-1', [1, 2].map((n) => ({
            id: `t${n}`, mediaId: MEDIA, offsetFrames: n * 1000, startStep: 0, endStep: 16,
        }))).arrangement);
    }, 'record 2 takes');
}

describe('undo of takes', () => {
    it('takes a placed recording back in one step: the clip, its track and its media', () => {
        record();
        expect(clip()?.takes).toHaveLength(2);
        expect(labels()).toEqual(['record 2 takes']);
        liveProject.undo('human');
        expect(clip()).toBeUndefined();
        expect(audioTrackStore.getSnapshot()).toEqual({ tracks: [], media: {} });
        liveProject.redo('human');
        expect(clip()?.takes?.map((t) => t.id)).toEqual(['t1', 't2']);
        expect(audioTrackStore.getSnapshot().media[MEDIA]?.frames).toBe(96000);
    });

    it('undoes a comp and the deletion of a take', () => {
        record();
        const placed = clip() as AudioClip;
        gesture(() => arrangementStore.set((a) => editTakes(a, placed.id, (c) => compTake(c, 't1', 4, 8))));
        const comped = clip() as AudioClip;
        expect(comped.comp).toEqual([{ fromStep: 0, take: 't2' }, { fromStep: 4, take: 't1' }, { fromStep: 8, take: 't2' }]);
        gesture(() => arrangementStore.set((a) => editTakes(a, placed.id, (c) => removeTake(c, 't2'))));
        expect(clip()?.takes?.map((t) => t.id)).toEqual(['t1']);
        expect(labels()).toEqual(['record 2 takes', 'comp takes', 'delete take']);
        liveProject.undo('human');
        expect(clip()).toEqual(comped);
        liveProject.undo('human');
        expect(clip()).toEqual(placed);
    });

    it('sends a peer the takes and their length, not the audio', () => {
        record();
        const song = liveProject.readSong();
        expect(song?.arrangement?.clips).toEqual([clip()]);
        expect(song?.media?.[MEDIA]).toEqual({ name: 'Audio 1 take 1–2', sampleRate: 48000, channels: 1, frames: 96000 });
        expect(JSON.stringify(song).length).toBeLessThan(200_000);
    });
});
