/**
 * The set on disk: `hyphon-sets/main/set.json`, over the same OPFS / IndexedDB /
 * memory backends as the ProjectStore. It holds project ids, never songs.
 */
import { detectBackend, type ProjectFileBackend } from '@/services/projectFileBackends';
import { EMPTY_SET, normalizeSet, type SongSet } from './setModel';

const SET_VERSION = 1;
const SET_PATH = 'hyphon-sets/main/set.json';

export class SetStore {
    private backendPromise: Promise<ProjectFileBackend> | null = null;
    /** Writes land in the order they were made, and a load sees all of them. */
    private pending: Promise<unknown> = Promise.resolve();
    private readonly backendOverride?: ProjectFileBackend;

    constructor(backendOverride?: ProjectFileBackend) {
        this.backendOverride = backendOverride;
    }

    private backend(): Promise<ProjectFileBackend> {
        if (this.backendOverride) return Promise.resolve(this.backendOverride);
        this.backendPromise ??= detectBackend();
        return this.backendPromise;
    }

    async load(): Promise<SongSet> {
        await this.pending;
        const text = await (await this.backend()).readText(SET_PATH);
        if (!text) return EMPTY_SET;
        try {
            return normalizeSet(JSON.parse(text));
        } catch {
            return EMPTY_SET;
        }
    }

    save(set: SongSet): Promise<void> {
        const text = JSON.stringify({ version: SET_VERSION, ...set });
        const write = this.pending.then(async () => (await this.backend()).writeFile(SET_PATH, text));
        this.pending = write.catch(() => undefined);
        return write;
    }
}

export const setStore = new SetStore();
