/** What the room panel says about things that went wrong (#1597 P3). */

import type { RoomSnapshot } from '../providers/webrtc';
import type { ViolationReason } from '../providers/webrtc/limits';

/** Follows "<name> was disconnected: ". */
const DROP_TEXT: Record<ViolationReason, string> = {
    'handshake-timeout': 'they did not answer in time.',
    'bad-secret': 'their link is not for this room.',
    version: 'they run another version of the app. Reload both pages.',
    'bad-signature': 'they could not prove that they may edit.',
    malformed: 'they sent something that makes no sense.',
    oversized: 'they sent more at once than is allowed.',
    rate: 'they sent too much, too fast.',
    'read-only': 'they tried to edit with a view-only link.',
    'bad-update': 'they sent an edit that would have damaged the song.',
    'slow-update': 'they sent an edit that would have frozen this page.',
    'forged-edit': 'they sent edits in your name.',
    'too-much-data': 'they made the song larger than a room can hold.',
    'too-slow': 'they could not keep up. They may come back.',
};

export function dropText(reason: ViolationReason, name: string | null): string {
    return `${name ?? 'Somebody'} was disconnected: ${DROP_TEXT[reason]}`;
}

/** The state of the room in a line, or null when there is nothing to say about it. */
export function connectionText({ signalling, connecting, unreachable, tooLarge }: RoomSnapshot): string[] {
    const lines: string[] = [];
    if (signalling === 'connecting') lines.push('Connecting to the signalling server…');
    if (signalling === 'full') lines.push('The room is full (8 people). Leave, and join again when somebody has left.');
    if (signalling === 'refused') lines.push('The signalling server refused this page.');
    if (connecting > 0) lines.push(`Connecting to ${connecting === 1 ? 'one person' : `${connecting} people`}…`);
    if (unreachable > 0) {
        lines.push(`${unreachable === 1 ? 'One person is' : `${unreachable} people are`} in the room, but your networks do not let you connect directly.`);
    }
    if (tooLarge) lines.push('The song has become too large to send to new people.');
    return lines;
}

/** Why a room could not be opened. */
export function openErrorText(error: unknown): string {
    if (typeof RTCPeerConnection === 'undefined') return 'This browser has no WebRTC, which rooms need.';
    if (!globalThis.crypto?.subtle) return 'Rooms need a secure page (https).';
    if (error instanceof DOMException && error.name === 'NotSupportedError') {
        return 'This browser is too old for rooms (it has no Ed25519 signatures).';
    }
    return `The room did not open: ${error instanceof Error ? error.message : String(error)}`;
}
