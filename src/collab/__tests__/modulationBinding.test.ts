/** The song's modulators as song data: shared over two tabs, named in the history, saved, and carried by an AI song. */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createModSource } from '@/audio/modulation/model';
import { normalizeLoadedSong } from '@/hooks/useSongStorage/migrate';
import { AISongImporter, parseAISongJSON } from '@/importers/ai-song';
import { exportAISong } from '@/importers/ai-song/exportAISong';
import { createValueStore } from '@/stores/valueStore';
import type { LfoSource, ModSource, SavedSongData, SongModulation } from '@/types';
import { createModulationBinding } from '../appBindings';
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

const lfo = (id: string, over: Partial<LfoSource> = {}): LfoSource => ({ ...createModSource('lfo', id) as LfoSource, ...over });
const START: SongModulation = {
    seed: 77,
    sources: [
        lfo('a', { destinations: [{ target: 'synthA', parameter: 'filterCutoff', depth: 0.2 }] }),
        lfo('b', { shape: 'custom', customLfoShape: [0, 0.5, 1, 0.5] }),
        createModSource('follower', 'c'),
    ],
};
const with_ = (id: string, over: object) => (m: SongModulation | null): SongModulation | null =>
    (m && { ...m, sources: m.sources.map((s) => (s.id === id ? { ...s, ...over } as ModSource : s)) });

async function twoTabs() {
    const hub = createChannelHub();
    const tab = (initial: SongModulation | null) => {
        const store = createValueStore<SongModulation | null>(initial);
        const runtime = new ProjectRuntime({ bindings: [createModulationBinding(store)] });
        runtimes.push(runtime);
        const edit = (fn: (m: SongModulation | null) => SongModulation | null) => {
            runtime.history.beginStep('human');
            store.set(fn);
        };
        return { store, runtime, edit };
    };
    const connect = (doc: Y.Doc) => providers.push(createLocalProvider(doc, { room: 'project:mod', createChannel: hub.createChannel }));
    const [a, b] = [tab(START), tab(null)];
    connect(a.runtime.doc);
    const docB = new Y.Doc();
    connect(docB);
    await hub.settle();
    b.runtime.adopt(docB);
    return { a, b, settle: () => hub.settle() };
}

describe('two tabs', () => {
    it('merge edits to different modulators and to different settings of one, and undo their own', async () => {
        const { a, b, settle } = await twoTabs();
        expect(b.store.getSnapshot()).toEqual(START);
        a.edit(with_('a', { division: '1/4' }));
        b.edit(with_('a', { phase: 0.5 }));
        b.edit(with_('b', { customLfoShape: [1, 1, 0, 0] }));
        b.edit((m) => m && { ...m, sources: m.sources.filter((s) => s.id !== 'c') });
        await settle();
        const merged = a.store.getSnapshot()!;
        expect(b.store.getSnapshot()).toEqual(merged);
        expect(merged.sources).toEqual([{ ...START.sources[0], division: '1/4', phase: 0.5 }, { ...START.sources[1], customLfoShape: [1, 1, 0, 0] }]);
        expect(b.runtime.history.undo('human')).toBe(true);
        await settle();
        expect(a.store.getSnapshot()!.sources.map((s) => s.id)).toEqual(['a', 'b', 'c']);
        expect(a.store.getSnapshot()!.sources[0]).toMatchObject({ division: '1/4' });
    });

    it('drop the member when the last one goes', async () => {
        const { a, b, settle } = await twoTabs();
        a.edit(() => null);
        await settle();
        expect(b.store.getSnapshot()).toBeNull();
    });
});

describe('a saved song', () => {
    const importSong = (json: string): SavedSongData => {
        const parsed = parseAISongJSON(json);
        if (!parsed.success) throw new Error(parsed.error);
        const result = new AISongImporter().convert(parsed.data);
        if (!result.success) throw new Error(JSON.stringify(result.error));
        return result.song;
    };
    const song = importSong(readFileSync('test-fixtures/ai-song/full.json', 'utf-8'));

    it('keeps its modulators, made safe, and an old song has none', () => {
        expect(normalizeLoadedSong({ ...song, modulation: START }, {}).modulation).toEqual(START);
        expect(normalizeLoadedSong(song, {}).modulation).toBeUndefined();
        const broken = { seed: -5, sources: [{ ...START.sources[0], rateHz: 1e9, shape: 'wobble' }, { kind: 'chaos' }, 4] };
        const loaded = normalizeLoadedSong({ ...song, modulation: broken } as unknown as SavedSongData, {}).modulation!;
        expect(loaded.sources).toEqual([{ ...START.sources[0], rateHz: 40 }]);
    });

    it('carries them through an AI song and back', () => {
        const exported = exportAISong({ ...song, modulation: START });
        expect(importSong(JSON.stringify(exported.song)).modulation).toEqual(START);
        expect('modulation' in exportAISong(song).song).toBe(false);
    });
});
