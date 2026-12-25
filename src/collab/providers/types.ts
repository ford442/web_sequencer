/**
 * The one interface every way of reaching other peers implements (#1597 D3):
 * `local` (BroadcastChannel — tabs of this browser, and the test provider)
 * and `webrtc` (peers on other machines); `relay` in a later slice.
 *
 * A provider keeps its doc in sync with the room's other docs and nothing
 * else: it never writes song data of its own. Updates it receives are applied
 * with the provider itself as the transaction origin, so `origin === provider`
 * tells remote changes from local ones.
 */

export type CollabProviderKind = 'local' | 'webrtc' | 'relay';

export type CollabProviderStatus = 'connected' | 'disconnected';

/** A grid cell: a pattern row (track key) and a step index. */
export interface CollabCursor {
    row: string;
    step: number;
}

/**
 * What a peer shows the others while it is in the room (#1597 P3, "awareness").
 * Ephemeral: it never enters the doc, is not saved and is not undoable.
 */
export interface CollabPresence {
    /** The step this peer is pointing at or has focused, or null. */
    cursor: CollabCursor | null;
    /** What it is on when that is not a step: a knob, a clip, a Song Mode cell (ids: `peerCursors.ts`). */
    control?: string;
    /** The name the person gave, for the peer list. */
    name?: string;
}

export interface CollabProvider {
    readonly kind: CollabProviderKind;
    /** Room name the provider joined. */
    readonly room: string;
    readonly status: CollabProviderStatus;
    /** True once at least one peer has answered this provider's sync request. */
    readonly synced: boolean;
    /** Doc client ids of the peers currently in the room. */
    peers(): number[];
    /**
     * Resolves true once a peer has answered, or false after `timeoutMs` with
     * no answer (alone in the room). Never rejects.
     */
    whenSynced(timeoutMs: number): Promise<boolean>;
    /** Announce this peer's presence to the room (null: show nothing). */
    setPresence(presence: CollabPresence | null): void;
    /** The other peers' presence, by doc client id (peers that announced none are absent). */
    presence(): ReadonlyMap<number, CollabPresence>;
    /** Called on any change of status, `synced`, the peer set or a peer's presence. */
    subscribe(listener: () => void): () => void;
    /** Leave the room. The doc is left as it is. */
    destroy(): void;
}
