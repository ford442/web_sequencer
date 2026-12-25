import type { ProjectFileBackend } from '@/services/ProjectStore';

/** A ProjectStore disk in memory, whose files a test can read and whose writes it can fail. */
export function memoryBackend(): ProjectFileBackend & { files: Map<string, Uint8Array>; failNextWrite: (path: string) => void } {
    const files = new Map<string, Uint8Array>();
    const failing = new Set<string>();
    return {
        kind: 'memory',
        files,
        failNextWrite: (path) => failing.add(path),
        writeFile(path, data) {
            if (failing.delete(path)) return Promise.reject(new Error(`disk full: ${path}`));
            files.set(path, typeof data === 'string' ? new TextEncoder().encode(data) : data);
            return Promise.resolve();
        },
        readFile: (path) => Promise.resolve(files.get(path) ?? null),
        readText(path) {
            const bytes = files.get(path);
            return Promise.resolve(bytes ? new TextDecoder().decode(bytes) : null);
        },
        exists: (path) => Promise.resolve(files.has(path)),
        deleteFile(path) {
            files.delete(path);
            return Promise.resolve();
        },
        listDirs: () => Promise.resolve([]),
        deleteDir(dir) {
            for (const key of [...files.keys()]) if (key.startsWith(`${dir}/`)) files.delete(key);
            return Promise.resolve();
        },
    };
}
