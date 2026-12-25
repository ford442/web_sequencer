/** `window.__HYPHON_COLLAB__`: the open collab session, for inspection and the e2e suite. */

import type { SavedSongData } from '@/types';
import type { CollabMode } from './collabQuery';
import type { HistoryEntry } from './history';
import { liveProject } from './liveProject';
import type { CollabPresence } from './providers/types';
import type { CollabSession } from './session';

export interface CollabDebugHandle {
    mode: CollabMode;
    projectId: string;
    room: string | null;
    /** Doc client id of this tab. */
    clientId: number;
    peers(): number[];
    /** The other tabs' presence (what they are on), by doc client id. */
    presence(): Record<number, CollabPresence>;
    synced(): boolean;
    readSong(): SavedSongData;
    flush(): Promise<void>;
    /** This tab's undo history (both editors), oldest first. */
    history(): readonly HistoryEntry[];
    undo(): boolean;
    redo(): boolean;
}

declare global {
    interface Window {
        __HYPHON_COLLAB__?: CollabDebugHandle;
    }
}

/** Returns the function that takes the handle away again. */
export function exposeCollabSession(mode: CollabMode, session: CollabSession): () => void {
    const handle: CollabDebugHandle = {
        mode,
        projectId: session.projectId,
        room: session.provider?.room ?? null,
        clientId: session.doc.clientID,
        peers: () => session.provider?.peers() ?? [],
        presence: () => Object.fromEntries(session.provider?.presence() ?? []),
        synced: () => session.provider?.synced ?? false,
        readSong: () => session.readSong(),
        flush: () => session.flush(),
        history: () => liveProject.getSnapshot().entries,
        undo: () => liveProject.undo(),
        redo: () => liveProject.redo(),
    };
    window.__HYPHON_COLLAB__ = handle;
    return () => {
        if (window.__HYPHON_COLLAB__ === handle) delete window.__HYPHON_COLLAB__;
    };
}
