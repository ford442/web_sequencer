/**
 * The collab room whose song is on screen (#1597 P3), or null. Kept apart from
 * the room code so the entry chunk can read it: autosave must not write
 * somebody else's song over this person's own.
 */
import { AUTOSAVE_PROJECT_ID } from '@/services/ProjectStore';
import { createValueStore } from './valueStore';

export interface CollabRoomInfo {
    /** The room's project in this browser. */
    projectId: string;
    /** This person shared it: the room's song is also their own. */
    ownSong: boolean;
    /** On the way out: the song on screen is neither one nor the other. */
    leaving?: boolean;
}

export const collabRoomStore = createValueStore<CollabRoomInfo | null>(null);

/** The project the song on screen is autosaved to; null while that is changing. */
export function autosaveProjectId(): string | null {
    const room = collabRoomStore.getSnapshot();
    if (room?.leaving) return null;
    return room && !room.ownSong ? room.projectId : AUTOSAVE_PROJECT_ID;
}
