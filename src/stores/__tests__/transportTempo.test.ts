import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { arrangementPlayhead } from '@/arrangement/playhead';
import { songModeStore } from '../songModeStore';
import { tempoMapStore } from '../tempoMapStore';
import { setTransportTempo, transportTempo } from '../transportTempo';
import { transportMixStore } from '../transportMixStore';

const bpms = () => tempoMapStore.getSnapshot()?.tempo.map((e) => e.bpm);

describe('the transport BPM', () => {
    const reset = () => {
        tempoMapStore.reset();
        songModeStore.reset();
        arrangementPlayhead.publish(-1);
        transportMixStore.setTempo(120);
    };
    beforeEach(() => {
        reset();
        songModeStore.set(true);
        tempoMapStore.set({
            tempo: [{ id: 'a', beat: 16, bpm: 90, curve: 'ramp' }, { id: 'b', beat: 32, bpm: 100, curve: 'step' }],
            meter: [],
        });
    });
    afterEach(reset);

    it('is the tempo at the playhead', () => {
        expect(transportTempo()).toBe(120);
        arrangementPlayhead.publish(64);
        expect(transportTempo()).toBe(90);
        // A ramp is even in time or in beats: either way it is between its ends here.
        arrangementPlayhead.publish(96);
        expect(transportTempo()).toBeGreaterThan(94);
        expect(transportTempo()).toBeLessThan(96);
        arrangementPlayhead.publish(500);
        expect(transportTempo()).toBe(100);
    });

    it('edits the event under the playhead, and the song’s tempo ahead of the first one', () => {
        setTransportTempo((bpm) => bpm + 1);
        expect(transportMixStore.getSnapshot().tempo).toBe(121);
        arrangementPlayhead.publish(96);
        setTransportTempo((bpm) => bpm + 1);
        expect(bpms()).toEqual([91, 100]);
        arrangementPlayhead.publish(128);
        setTransportTempo(999);
        expect(bpms()).toEqual([91, 300]);
        expect(transportMixStore.getSnapshot().tempo).toBe(121);
    });

    it('is the song’s one tempo while a pattern plays, and in a song without tempo events', () => {
        songModeStore.set(false);
        arrangementPlayhead.publish(64);
        expect(transportTempo()).toBe(120);
        setTransportTempo(130);
        songModeStore.set(true);
        tempoMapStore.reset();
        expect(transportTempo()).toBe(130);
        setTransportTempo(140);
        expect(transportMixStore.getSnapshot().tempo).toBe(140);
        expect(tempoMapStore.getSnapshot()).toBeNull();
    });
});
