/**
 * Tempo and meter events over two tabs (#1828): edits to different events merge,
 * edits to one place end the same in both, and each tab undoes only its own.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createValueStore } from '@/stores/valueStore';
import { putMeterEvent, putTempoEvent, removeMapEvent } from '@/arrangement/tempoMapEdit';
import type { SongTempoMap } from '@/types';
import { createTempoMapBinding } from '../appBindings';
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

const START: SongTempoMap = {
    tempo: [
        { id: 'a', beat: 16, bpm: 90, curve: 'step' },
        { id: 'b', beat: 32, bpm: 90, curve: 'ramp' },
        { id: 'c', beat: 48, bpm: 120, curve: 'step' },
    ],
    meter: [{ id: 'm', bar: 4, numerator: 3, denominator: 4 }],
};

function createTab(initial: SongTempoMap | null) {
    const store = createValueStore<SongTempoMap | null>(initial);
    const runtime = new ProjectRuntime({ bindings: [createTempoMapBinding(store)] });
    runtimes.push(runtime);
    const edit = (fn: (map: SongTempoMap | null) => SongTempoMap | null) => {
        runtime.history.beginStep('human');
        store.set(fn);
    };
    return { store, runtime, edit };
}

async function twoTabs(initial: SongTempoMap | null = START) {
    const hub = createChannelHub();
    const connect = (doc: Y.Doc) =>
        providers.push(createLocalProvider(doc, { room: 'project:tempo', createChannel: hub.createChannel }));
    const [a, b] = [createTab(initial), createTab(null)];
    connect(a.runtime.doc);
    const docB = new Y.Doc();
    connect(docB);
    await hub.settle();
    b.runtime.adopt(docB);
    return { a, b, settle: () => hub.settle() };
}

describe('tempo map binding: two tabs', () => {
    it('merges edits to different events, and undoes them separately', async () => {
        const { a, b, settle } = await twoTabs();
        expect(b.store.getSnapshot()).toEqual(START);
        a.edit((m) => removeMapEvent(m, 'a'));
        b.edit((m) => putTempoEvent(m, { ...START.tempo[2], bpm: 140 }));
        a.edit((m) => putTempoEvent(m, { beat: 64, bpm: 60, curve: 'step' }));
        b.edit((m) => putMeterEvent(m, { bar: 8, numerator: 7, denominator: 8 }));
        await settle();
        const merged = a.store.getSnapshot()!;
        expect(b.store.getSnapshot()).toEqual(merged);
        expect(merged.tempo.map((e) => [e.beat, e.bpm])).toEqual([[32, 90], [48, 140], [64, 60]]);
        expect(merged.meter.map((e) => [e.bar, e.numerator])).toEqual([[4, 3], [8, 7]]);

        expect(b.runtime.history.undo('human')).toBe(true);
        expect(b.runtime.history.undo('human')).toBe(true);
        await settle();
        expect(a.store.getSnapshot()!.tempo.map((e) => [e.beat, e.bpm])).toEqual([[32, 90], [48, 120], [64, 60]]);
        expect(a.store.getSnapshot()!.meter).toEqual(START.meter);
    });

    it('two events put on one beat at once end as the same single event in both tabs', async () => {
        const { a, b, settle } = await twoTabs();
        a.edit((m) => putTempoEvent(m, { beat: 64, bpm: 60, curve: 'step' }));
        b.edit((m) => putTempoEvent(m, { beat: 64, bpm: 200, curve: 'ramp' }));
        await settle();
        const merged = a.store.getSnapshot()!;
        expect(b.store.getSnapshot()).toEqual(merged);
        expect(merged.tempo.filter((e) => e.beat === 64)).toHaveLength(1);
    });

    it('removing the last event clears the map in both tabs', async () => {
        const { a, b, settle } = await twoTabs({ tempo: [], meter: START.meter });
        b.edit((m) => removeMapEvent(m, 'm'));
        await settle();
        expect(a.store.getSnapshot()).toBeNull();
        expect(b.store.getSnapshot()).toBeNull();
    });
});
