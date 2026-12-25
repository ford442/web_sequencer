/**
 * What one peer may cost us (docs/collab.md, "What a malicious peer can
 * send"). Each number is there; change both together.
 */

export interface Rate {
    /** Tokens available at once. */
    burst: number;
    /** Tokens gained per second. */
    perSecond: number;
}

const KIB = 1024;
const MIB = 1024 * KIB;

export const LIMITS = {
    /** One data-channel message, sealed. */
    frameBytes: 16 * KIB,
    /** One message after reassembly: a document state or an update. */
    messageBytes: 8 * MIB,
    /** Messages that are neither. */
    smallMessageBytes: 64 * KIB,
    presenceBytes: 1 * KIB,
    handshakeMs: 15_000,
    frames: { burst: 2000, perSecond: 200 },
    bytes: { burst: 24 * MIB, perSecond: 1 * MIB },
    presence: { burst: 60, perSecond: 30 },
    /** Each one may cost us an upload of the whole song. */
    syncRequests: { burst: 4, perSecond: 0.2 },
    pings: { burst: 20, perSecond: 4 },
    /** Longest one update may take to merge into the quarantine copy. */
    mergeMs: 1500,
    /** Merge time a peer may use, in milliseconds. */
    mergeTime: { burst: 4000, perSecond: 100 },
    docBytes: 32 * MIB,
    /** Our own queue towards a peer that reads slowly. */
    queuedBytes: 16 * MIB,
    /** People in a room, this one included. The relay has the same limit. */
    roomSize: 8,
    /** New connections, over the whole room. */
    connections: { burst: 16, perSecond: 1 / 6 },
} as const;

/** Honest senders keep to this share of the receiver's limits. */
const SENDER_SHARE = 0.8;
export const senderRate = (rate: Rate): Rate => ({ burst: rate.burst * SENDER_SHARE, perSecond: rate.perSecond * SENDER_SHARE });

export class TokenBucket {
    private tokens: number;
    private last: number;
    private readonly rate: Rate;
    private readonly now: () => number;

    constructor(rate: Rate, now: () => number) {
        this.rate = rate;
        this.now = now;
        this.tokens = rate.burst;
        this.last = now();
    }

    /** Take `n` tokens; false (and none taken) when there are not enough. */
    take(n = 1): boolean {
        this.refill();
        if (n > this.tokens) return false;
        this.tokens -= n;
        return true;
    }

    /** Milliseconds until `n` tokens are there (0 when they are). */
    waitMs(n = 1): number {
        this.refill();
        return n <= this.tokens ? 0 : Math.ceil(((n - this.tokens) / this.rate.perSecond) * 1000);
    }

    private refill(): void {
        const at = this.now();
        this.tokens = Math.min(this.rate.burst, this.tokens + (Math.max(0, at - this.last) / 1000) * this.rate.perSecond);
        this.last = at;
    }
}

/** Why a peer was dropped. The panel has a sentence for each. */
export type ViolationReason =
    | 'handshake-timeout'
    | 'bad-secret'
    | 'version'
    | 'bad-signature'
    | 'malformed'
    | 'oversized'
    | 'rate'
    | 'read-only'
    | 'bad-update'
    | 'slow-update'
    | 'forged-edit'
    | 'too-much-data'
    | 'too-slow';

/** Thrown by anything that reads peer data; the link turns it into a dropped peer. */
export class PeerViolation extends Error {
    readonly reason: ViolationReason;

    constructor(reason: ViolationReason, detail?: string) {
        super(detail ? `${reason}: ${detail}` : reason);
        this.name = 'PeerViolation';
        this.reason = reason;
    }
}
