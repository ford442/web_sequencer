/**
 * Starts the project runtime (#1597 P2) and what collaborates through it.
 * Mounted lazily by App.tsx on every page load, so Yjs stays out of the entry
 * chunk.
 *
 * Always: the stores are bound to a private project doc, undo goes through it,
 * and a pointer down or key press starts a new undo step (one gesture, one
 * step).
 *
 * `?collab=local` (P1): the session's doc (rebuilt from the project's update log
 * and kept in sync with this browser's other tabs) becomes the project doc, so
 * this tab shows the room's song, every edit here reaches the other tabs, and
 * what the other tabs are on is outlined here (peerCursors.ts).
 *
 * `?collab=webrtc` (P3): the panel that shares the song with other machines
 * (room/RoomPanel.tsx), another lazy chunk.
 */

import { Suspense, lazy, useEffect, type ReactNode } from 'react';
import { AUTOSAVE_PROJECT_ID, projectStore } from '@/services/ProjectStore';
import type { CollabMode } from './collabQuery';
import { BOUND_SONG_FIELDS } from './appBindings';
import { exposeCollabSession } from './debugHandle';
import { liveProject } from './liveProject';
import { bindPeerCursors, peerColor, peerColors } from './peerCursors';
import { startLiveProject } from './liveProjectRuntime';
import { createLocalProvider } from './providers/local';
import { openCollabSession, type CollabSession } from './session';

const RoomPanel = lazy(() => import('./room/RoomPanel'));

interface SharedSession {
    promise: Promise<CollabSession>;
    users: number;
    /** Gives the project doc back to a private one; set once the runtime adopted the session's. */
    releaseDoc: (() => void) | null;
}

// One session per page, shared across mounts: StrictMode's mount → unmount →
// mount must not open (and attach) a second session while the first is live.
let shared: SharedSession | null = null;

function acquire(): SharedSession {
    if (!shared) {
        const projectId = AUTOSAVE_PROJECT_ID;
        const entry: SharedSession = {
            users: 0,
            releaseDoc: null,
            promise: openCollabSession({
                projectId,
                store: projectStore,
                storeFields: BOUND_SONG_FIELDS,
                connect: (doc) => createLocalProvider(doc, { room: `project:${projectId}` }),
            }),
        };
        entry.promise.then(
            (session) => {
                if (shared === entry) entry.releaseDoc = startLiveProject().adopt(session.doc);
            },
            () => undefined,
        );
        shared = entry;
    }
    shared.users++;
    return shared;
}

function release(entry: SharedSession): void {
    entry.users--;
    // Deferred, so an immediate remount picks the same session back up.
    setTimeout(() => {
        if (entry.users > 0 || shared !== entry) return;
        shared = null;
        void entry.promise
            .then((session) => {
                // The runtime must leave the doc before the session destroys it.
                entry.releaseDoc?.();
                entry.releaseDoc = null;
                return session.close();
            })
            .catch((err: unknown) => {
                console.warn('[collab] session did not close cleanly', err);
            });
    }, 0);
}

/**
 * A new pointer gesture or key press is a new undo step (key repeat is not),
 * and what one pointer gesture does stays in its step until the pointer is up.
 */
function useGestureBoundaries(): void {
    useEffect(() => {
        let release: ReturnType<typeof setTimeout> | undefined;
        const releaseNow = () => {
            clearTimeout(release);
            liveProject.holdGesture(false);
        };
        const onPointerDown = () => {
            releaseNow();
            liveProject.beginGesture();
            liveProject.holdGesture(true);
        };
        // After the writes this event itself causes.
        const onPointerEnd = () => {
            release = setTimeout(releaseNow, 0);
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (!event.repeat) liveProject.beginGesture();
        };
        window.addEventListener('pointerdown', onPointerDown, true);
        window.addEventListener('pointerup', onPointerEnd, true);
        window.addEventListener('pointercancel', onPointerEnd, true);
        // A pointer let go in another window may never say so.
        window.addEventListener('blur', releaseNow);
        window.addEventListener('keydown', onKeyDown, true);
        return () => {
            window.removeEventListener('pointerdown', onPointerDown, true);
            window.removeEventListener('pointerup', onPointerEnd, true);
            window.removeEventListener('pointercancel', onPointerEnd, true);
            window.removeEventListener('blur', releaseNow);
            window.removeEventListener('keydown', onKeyDown, true);
            releaseNow();
        };
    }, []);
}

/** `?collab=local`: this browser's tabs in one room, for as long as the bridge is mounted. */
function useLocalRoom(enabled: boolean): void {
    useEffect(() => {
        if (!enabled) return;
        let active = true;
        let leave = () => {};
        const entry = acquire();
        entry.promise.then(
            (session) => {
                if (!active) return;
                const { provider, doc } = session;
                const hide = exposeCollabSession('local', session);
                const unbindCursors = provider && bindPeerCursors(provider, {
                    colorOf: (clientId) => peerColors([doc.clientID, ...provider.peers()]).get(clientId) ?? peerColor(clientId),
                });
                leave = () => {
                    unbindCursors?.();
                    hide();
                };
            },
            (err: unknown) => console.warn('[collab] could not open the session', err),
        );
        return () => {
            active = false;
            leave();
            release(entry);
        };
    }, [enabled]);
}

export default function CollabBridge({ mode }: { mode: CollabMode | null }): ReactNode {
    useEffect(() => {
        startLiveProject();
    }, []);
    useGestureBoundaries();
    useLocalRoom(mode === 'local');
    return mode === 'webrtc' ? <Suspense fallback={null}><RoomPanel /></Suspense> : null;
}
