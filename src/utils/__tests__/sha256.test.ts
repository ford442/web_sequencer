import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Sha256 } from '../sha256';

describe('Sha256', () => {
    it.each([0, 1, 55, 56, 63, 64, 65, 119, 128, 1000, 70_001])('matches node:crypto for %i bytes, however they arrive', (length) => {
        const data = Uint8Array.from({ length }, (_, i) => (i * 31 + (i >> 8)) & 0xff);
        const expected = createHash('sha256').update(data).digest('hex');
        expect(new Sha256().update(data).hex()).toBe(expected);
        const pieces = new Sha256();
        for (let at = 0, n = 1; at < length; at += n, n = (n * 7) % 97 + 1) pieces.update(data.subarray(at, at + n));
        expect(pieces.hex()).toBe(expected);
    });
});
