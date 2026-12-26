/**
 * The channel strips over two tabs (#1796): each tab has its own store and
 * runtime, kept in one room by the local provider. Edits converge field by
 * field, and each tab undoes only its own.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { NEUTRAL_MIXER, withStrip, type MixerStripPatch } from '@/audio/mixer/model';
import { createValueStore } from '@/stores/valueStore';
import type { MixTrackKey, SongMixer } from '@/types';
import { createMixerBinding } from '../appBindings';
import { createLocalProvider } from '../providers/local';
import type { CollabProvider } from '../providers/types';
import { ProjectRuntime } from '../runtime';
import { createChannelHub } from './channelHub';

const runtimes: ProjectRuntime[] = [];
const providers: CollabProvider[] = [];
afterEach(() => {
    providers.splice(0).forEach((p) => p.destroy());
    runtimes.splice(0).forEach((r) => r.destroy());
});

function createTab() {
    const store = createValueStore<SongMixer>(NEUTRAL_MIXER);
    const runtime = new ProjectRuntime({ bindings: [createMixerBinding(store)] });
    runtimes.push(runtime);
    const edit = (track: MixTrackKey, patch: MixerStripPatch) => {
        runtime.history.beginStep('human');
        store.set((m) => withStrip(m, track, patch));
    };
    return { store, runtime, edit };
}

async function twoTabs() {
    const hub = createChannelHub();
    const connect = (doc: Y.Doc) =>
        providers.push(createLocalProvider(doc, { room: 'project:mix', createChannel: hub.createChannel }));
    const [a, b] = [createTab(), createTab()];
    connect(a.runtime.doc);
    // The second tab opens the room's doc and takes it into its store.
    const docB = new Y.Doc();
    connect(docB);
    await hub.settle();
    b.runtime.adopt(docB);
    return { a, b, settle: () => hub.settle() };
}

describe('mixer binding: two tabs', () => {
    it('merges edits to one strip and undoes them separately', async () => {
        const { a, b, settle } = await twoTabs();
        a.edit('kick', { eq: { lowGain: 6 } });
        b.edit('kick', { reverbSend: 0.4 });
        a.edit('snare', { mute: true });
        await settle();
        expect(b.store.getSnapshot()).toEqual(a.store.getSnapshot());
        const { kick, snare } = a.store.getSnapshot();
        expect([kick.eq.lowGain, kick.reverbSend, snare.mute]).toEqual([6, 0.4, true]);

        // B undoes its send; A's EQ and mute stay in both tabs.
        expect(b.runtime.history.undo('human')).toBe(true);
        await settle();
        expect(a.store.getSnapshot().kick.reverbSend).toBe(0);
        expect(a.store.getSnapshot().kick.eq.lowGain).toBe(6);
        expect(b.store.getSnapshot().snare.mute).toBe(true);

        // A undoes the mute, then the EQ.
        expect(a.runtime.history.undo('human')).toBe(true);
        expect(a.runtime.history.undo('human')).toBe(true);
        await settle();
        expect(b.store.getSnapshot()).toEqual(NEUTRAL_MIXER);
        expect(a.store.getSnapshot()).toEqual(NEUTRAL_MIXER);
    });
});
