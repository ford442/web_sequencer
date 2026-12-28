/**
 * SHA-256 over data that arrives in pieces (FIPS 180-4). `crypto.subtle` wants
 * the whole message in one buffer; a take can be longer than memory should hold
 * (#1812). Gives what `sha256Hex` (`MediaStore.ts`) gives for the same bytes.
 */

const K = new Uint32Array(64);
const INITIAL = new Uint32Array(8);
(() => {
    // The constants are the fractional parts of the cube / square roots of the first primes.
    const frac = (x: number) => ((x - Math.floor(x)) * 2 ** 32) >>> 0;
    let n = 0;
    for (let p = 2; n < 64; p++) {
        let prime = true;
        for (let d = 2; d * d <= p; d++) if (p % d === 0) { prime = false; break; }
        if (!prime) continue;
        if (n < 8) INITIAL[n] = frac(Math.sqrt(p));
        K[n++] = frac(Math.cbrt(p));
    }
})();

export class Sha256 {
    private readonly state = INITIAL.slice();
    private readonly w = new Uint32Array(64);
    private readonly tail = new Uint8Array(64);
    private tailLength = 0;
    private bytes = 0;

    update(data: Uint8Array): this {
        this.bytes += data.length;
        let at = 0;
        if (this.tailLength > 0) {
            at = Math.min(64 - this.tailLength, data.length);
            this.tail.set(data.subarray(0, at), this.tailLength);
            this.tailLength += at;
            if (this.tailLength < 64) return this;
            this.block(this.tail, 0);
            this.tailLength = 0;
        }
        for (; at + 64 <= data.length; at += 64) this.block(data, at);
        this.tail.set(data.subarray(at));
        this.tailLength = data.length - at;
        return this;
    }

    /** The digest in lower-case hex. The hash is finished: no more `update`. */
    hex(): string {
        const bits = this.bytes * 8;
        const end = new Uint8Array(this.tailLength < 56 ? 64 : 128);
        end.set(this.tail.subarray(0, this.tailLength));
        end[this.tailLength] = 0x80;
        const view = new DataView(end.buffer);
        view.setUint32(end.length - 8, Math.floor(bits / 2 ** 32));
        view.setUint32(end.length - 4, bits >>> 0);
        for (let at = 0; at < end.length; at += 64) this.block(end, at);
        return Array.from(this.state, (x) => x.toString(16).padStart(8, '0')).join('');
    }

    private block(data: Uint8Array, at: number): void {
        const { w, state } = this;
        for (let i = 0; i < 16; i++, at += 4) {
            w[i] = (data[at] << 24) | (data[at + 1] << 16) | (data[at + 2] << 8) | data[at + 3];
        }
        for (let i = 16; i < 64; i++) {
            const a = w[i - 15];
            const b = w[i - 2];
            const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
            const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
        }
        let [a, b, c, d, e, f, g, h] = state;
        for (let i = 0; i < 64; i++) {
            const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
            const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
            h = g; g = f; f = e; e = (d + t1) | 0;
            d = c; c = b; b = a; a = (t1 + t2) | 0;
        }
        state[0] += a; state[1] += b; state[2] += c; state[3] += d;
        state[4] += e; state[5] += f; state[6] += g; state[7] += h;
    }
}
