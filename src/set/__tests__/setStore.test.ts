import { describe, expect, it } from 'vitest';
import type { ProjectFileBackend } from '@/services/projectFileBackends';
import { EMPTY_SET, type SongSet } from '../setModel';
import { SetStore } from '../setStore';

const setOf = (toBar: number): SongSet => ({ songs: [{ projectId: 'a', name: 'A', fromBar: 0, toBar }], transitions: [] });

/** One file; `delays` and `failures` are used up write by write. */
function backend(delays: number[] = [], failures: boolean[] = []) {
    let text: string | null = null;
    const partial: Partial<ProjectFileBackend> = {
        readText: () => Promise.resolve(text),
        writeFile: async (_path, data) => {
            await new Promise((resolve) => setTimeout(resolve, delays.shift() ?? 0));
            if (failures.shift()) throw new Error('quota');
            text = data as string;
        },
    };
    return { backend: partial as ProjectFileBackend, put: (value: string) => { text = value; } };
}

describe('SetStore', () => {
    it('lands writes in order, and a load waits for them', async () => {
        const store = new SetStore(backend([20, 0]).backend);
        void store.save(setOf(4));
        void store.save(setOf(8));
        expect(await store.load()).toEqual(setOf(8));
    });

    it('reports a failed write and takes the next one', async () => {
        const store = new SetStore(backend([], [true]).backend);
        await expect(store.save(setOf(4))).rejects.toThrow('quota');
        await store.save(setOf(8));
        expect(await store.load()).toEqual(setOf(8));
    });

    it('reads a missing or damaged file as an empty set', async () => {
        const file = backend();
        const store = new SetStore(file.backend);
        expect(await store.load()).toEqual(EMPTY_SET);
        file.put('{"songs":[');
        expect(await store.load()).toEqual(EMPTY_SET);
    });
});
