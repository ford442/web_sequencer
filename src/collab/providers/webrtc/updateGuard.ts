/**
 * Lets a peer's Yjs update into the document only after it has been tried on
 * a copy (docs/collab.md, "Why the quarantine copy").
 *
 * `Y.decodeUpdate` accepts updates that then throw in the middle of
 * `Y.applyUpdate`, which leaves a document half changed; and a small update
 * can be built so that merging it takes minutes. Both happen to the copy,
 * which is thrown away, and never to the document.
 *
 * Nor does the document take an update that builds on edits it does not have.
 * Yjs would keep it for later, inside the document and everything saved from
 * it; damaged ones kept like that made documents that read differently, or
 * threw, when they were loaded again.
 */

import * as Y from 'yjs';
import { LIMITS, PeerViolation, type TokenBucket } from './limits';

const GUARD = 'hyphon:guard';

export interface UpdateLimits {
    mergeMs: number;
    docBytes: number;
}

type DecodedUpdate = ReturnType<typeof Y.decodeUpdate>;

class MergeDeadline extends Error {}

/** Whether `doc`, with `update`, has every edit that `update` refers to. */
function hasAllItBuildsOn(doc: Y.Doc, { structs, ds }: DecodedUpdate): boolean {
    const ends = new Map<number, number>();
    const endOf = (client: number) => ends.get(client) ?? Y.getState(doc.store, client);
    for (const struct of structs) {
        if (struct instanceof Y.Skip) continue;
        const { client, clock } = struct.id;
        if (clock > endOf(client)) return false;
        ends.set(client, Math.max(endOf(client), clock + struct.length));
    }
    const has = (id: unknown) => !(id instanceof Y.ID) || id.clock < endOf(id.client);
    for (const struct of structs) {
        if (struct instanceof Y.Item && !(has(struct.origin) && has(struct.rightOrigin) && has(struct.parent))) return false;
    }
    for (const [client, deletes] of ds.clients) {
        if (deletes.some(({ clock, len }) => clock + len > endOf(client))) return false;
    }
    return true;
}

const waitsForMore = ({ store }: Y.Doc) => store.pendingStructs !== null || store.pendingDs !== null;

/**
 * Apply `update` to `doc`, giving up after `ms`. Yjs asks the struct store for
 * its clients at least once per struct, so that is where the clock is looked
 * at. Leaves `doc` unusable when it throws.
 */
function applyWithDeadline(doc: Y.Doc, update: Uint8Array, ms: number, now: () => number): void {
    const { clients } = doc.store;
    const end = now() + ms;
    let lookups = 0;
    clients.get = function get(client: number) {
        if ((++lookups & 255) === 0 && now() > end) throw new MergeDeadline();
        return Map.prototype.get.call(this, client) as ReturnType<typeof clients.get>;
    };
    try {
        Y.applyUpdate(doc, update, GUARD);
    } finally {
        Reflect.deleteProperty(clients, 'get');
    }
}

export class UpdateGuard {
    private readonly doc: Y.Doc;
    private readonly limits: UpdateLimits;
    private readonly now: () => number;
    private copy: Y.Doc | null = null;
    /** Updates the document has and the copy does not yet. */
    private behind: Uint8Array[] = [];
    /** Origin of the update being applied to the document, while it is. */
    private admitting: unknown = null;
    /** Size of the whole document at the last count, and what came in since. */
    private docBytes = 0;

    constructor(doc: Y.Doc, limits: UpdateLimits = LIMITS, now: () => number = () => performance.now()) {
        this.doc = doc;
        this.limits = limits;
        this.now = now;
        doc.on('update', this.onDocUpdate);
    }

    /**
     * Apply a peer's update to the document with `origin`, or throw
     * `PeerViolation` and leave the document as it was. `mergeTime` is that
     * peer's budget, in milliseconds.
     *
     * False, and nothing applied, when the update builds on edits that the
     * document does not have: another peer's, still on their way. The sender
     * has them, so its whole state is what to ask for.
     */
    admit(update: Uint8Array, origin: unknown, mergeTime?: TokenBucket): boolean {
        const decoded = this.decode(update);
        if (!hasAllItBuildsOn(this.doc, decoded)) return false;
        const copy = this.syncedCopy();
        const before = this.now();
        try {
            applyWithDeadline(copy, update, this.limits.mergeMs, this.now);
        } catch (err) {
            // Half applied: nothing on it can be trusted.
            this.dropCopy();
            if (err instanceof MergeDeadline) throw new PeerViolation('slow-update', `over ${this.limits.mergeMs} ms`);
            throw new PeerViolation('bad-update', err instanceof Error ? err.message : undefined);
        }
        try {
            if (mergeTime && !mergeTime.take(this.now() - before)) throw new PeerViolation('slow-update', 'merge time used up');
            // Edits that wait for each other, which no editor makes.
            if (waitsForMore(copy) && !waitsForMore(this.doc)) throw new PeerViolation('bad-update', 'incomplete');
            this.checkSize(copy, update);
        } catch (err) {
            this.dropCopy();
            throw err;
        }
        this.admitting = origin;
        try {
            Y.applyUpdate(this.doc, update, origin);
        } finally {
            this.admitting = null;
        }
        return true;
    }

    destroy(): void {
        this.doc.off('update', this.onDocUpdate);
        this.dropCopy();
    }

    private decode(update: Uint8Array): DecodedUpdate {
        let decoded: DecodedUpdate;
        try {
            decoded = Y.decodeUpdate(update);
        } catch (err) {
            throw new PeerViolation('malformed', err instanceof Error ? err.message : 'not a Yjs update');
        }
        // Structs under this tab's client id can only come from this tab.
        const self = this.doc.clientID;
        const written = Y.getState(this.doc.store, self);
        for (const struct of decoded.structs) {
            if (struct.id.client === self && struct.id.clock + struct.length > written) {
                throw new PeerViolation('forged-edit');
            }
        }
        return decoded;
    }

    private checkSize(copy: Y.Doc, update: Uint8Array): void {
        this.docBytes += update.byteLength;
        if (this.docBytes <= this.limits.docBytes) return;
        // Edits that replace each other add up to more than the document: count it.
        this.docBytes = Y.encodeStateAsUpdate(copy).byteLength;
        if (this.docBytes > this.limits.docBytes) throw new PeerViolation('too-much-data', `${this.docBytes} bytes of document`);
    }

    private syncedCopy(): Y.Doc {
        if (!this.copy) {
            this.copy = new Y.Doc({ gc: this.doc.gc });
            const state = Y.encodeStateAsUpdate(this.doc);
            this.docBytes = state.byteLength;
            this.behind = [state];
        }
        for (const update of this.behind) Y.applyUpdate(this.copy, update, GUARD);
        this.behind = [];
        return this.copy;
    }

    private dropCopy(): void {
        this.copy?.destroy();
        this.copy = null;
        this.behind = [];
    }

    private readonly onDocUpdate = (update: Uint8Array, origin: unknown): void => {
        // The copy has the update being admitted; edits the app makes in response to it, it has not.
        if (!this.copy || (this.admitting !== null && origin === this.admitting)) return;
        this.behind.push(update);
    };
}
