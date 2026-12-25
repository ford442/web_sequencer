/**
 * What it takes to be in a room (#1597 P3): the `webrtc` provider, the keys, and the
 * session that keeps the room's document on this disk. A chunk of its own,
 * fetched when somebody presses SHARE or JOIN and not before
 * (`compressed.collabWebrtcChunkMaxBytes` in dist-budget.json).
 */

import type { SavedSongData } from '@/types';
import { isEmptySong } from '../fields';
import { createWebrtcProvider, type WebrtcProvider } from '../providers/webrtc';
import {
    createRoomSecret, decodeRoomSecret, deriveRoomKeys, encodeRoomSecret, type RoomKeys,
} from '../providers/webrtc/roomKeys';
import { createRtcConnector, makeCertificates, type ConnectorHandlers, type RoomConnector } from '../providers/webrtc/rtcConnector';
import { fitsSongField } from '../remoteShape';
import { openCollabSession, type CollabSession, type SessionProjectStore } from '../session';
import type { RoomConfig } from './roomConfig';

export { RoomTransport } from './roomTransport';
export { fitsSongField, isEmptySong };

/** A room this browser has the link of; nothing is connected yet. */
export interface RoomPass {
    keys: RoomKeys;
    /** The room's project in this browser's ProjectStore. */
    projectId: string;
    /** Room secrets for the two links; null for the one this browser cannot make. */
    editorSecret: string | null;
    viewerSecret: string;
}

export interface OpenRoom {
    session: CollabSession;
    provider: WebrtcProvider;
}

/** The room a link's secret belongs to, or null when it is not one. */
export async function roomPass(secretText: string): Promise<RoomPass | null> {
    const secret = decodeRoomSecret(secretText);
    if (!secret) return null;
    const keys = await deriveRoomKeys(secret);
    return {
        keys,
        projectId: `room-${keys.roomId}`,
        editorSecret: secret.signingKey ? encodeRoomSecret(secret, 'editor') : null,
        viewerSecret: encodeRoomSecret(secret, 'viewer'),
    };
}

/** A new room's editor secret. */
export async function newRoomSecret(): Promise<string> {
    return encodeRoomSecret(await createRoomSecret(), 'editor');
}

export interface OpenRoomOptions {
    pass: RoomPass;
    config: RoomConfig;
    store: SessionProjectStore;
    /** The song to share. Only whoever makes the room has one: a room is never filled from somewhere else. */
    seed?: SavedSongData;
    /** Tests: channels without a network. */
    connect?: (handlers: ConnectorHandlers) => RoomConnector;
}

export async function openRoom({ pass, config, store, seed, connect }: OpenRoomOptions): Promise<OpenRoom> {
    const { keys, projectId } = pass;
    const certificates = connect ? [] : await makeCertificates();
    let provider: WebrtcProvider | null = null;
    const session = await openCollabSession({
        projectId,
        store,
        seed,
        remote: true,
        connect: (doc) => {
            provider = createWebrtcProvider(doc, {
                keys,
                connect: connect ?? ((handlers) => createRtcConnector({ ...config, certificates, keys, clientId: doc.clientID, handlers })),
            });
            return provider;
        },
    });
    if (!provider) throw new Error('The room did not open');
    return { session, provider };
}
