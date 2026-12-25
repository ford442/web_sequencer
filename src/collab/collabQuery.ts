/**
 * `?collab=…` (#1597) turns collaboration on:
 *
 *   local    a session on the autosave project, shared by this browser's tabs (P1)
 *   webrtc   a SHARE button, for a room with people on other machines (P3)
 *
 * Kept apart from the session code so App.tsx can check the flag without
 * pulling Yjs into the entry chunk.
 */

export type CollabMode = 'local' | 'webrtc';

export function collabModeFromSearch(search: string): CollabMode | null {
    const mode = new URLSearchParams(search).get('collab');
    return mode === 'local' || mode === 'webrtc' ? mode : null;
}
