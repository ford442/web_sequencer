import { describe, expect, it } from 'vitest';
import { encodeMediaFile, parseMediaHeader } from '@/audio/media/mediaFile';
import { sha256Hex } from '@/audio/media/MediaStore';
import { buildPeaks } from '@/audio/media/peaks';
import { TakeFileWriter } from '../takeFileWriter';
import { scanTake, writeTakeMedia } from '../takeImport';
import { MemTakeFile } from './memTakeFile';

const RATE = 48000;

function takeOf(planar: Float32Array[]): MemTakeFile {
    const file = new MemTakeFile();
    const writer = new TakeFileWriter(file, { sampleRate: RATE, channels: planar.length });
    const frames = planar[0].length;
    const interleaved = new Float32Array(frames * planar.length);
    planar.forEach((ch, c) => ch.forEach((v, i) => { interleaved[i * planar.length + c] = v; }));
    writer.append(interleaved, frames);
    writer.commit();
    return file;
}

describe('takeImport', () => {
    // Longer than one chunk, and not a multiple of it.
    const left = Float32Array.from({ length: 150_001 }, (_, i) => Math.sin(i / 9) * 0.7);
    const right = Float32Array.from({ length: 150_001 }, (_, i) => Math.cos(i / 13) * 0.3);

    it.each([['mono', [left]], ['stereo', [left, right]]])('gives the file and the id an import of the same audio gives (%s)', async (_n, planar) => {
        const take = takeOf(planar);
        const scanned = scanTake(take);
        const target = new MemTakeFile();
        writeTakeMedia(take, scanned, target);
        const expected = encodeMediaFile(planar, RATE);
        expect(Buffer.from(target.bytes).equals(Buffer.from(expected))).toBe(true);
        expect(scanned.mediaId).toBe(await sha256Hex(expected));
        expect(scanned.peaks).toEqual(buildPeaks(planar));
    });

    it('leaves a file the store reads as missing when it is cut off half way', () => {
        const take = takeOf([left]);
        const scanned = scanTake(take);
        const target = new MemTakeFile();
        let writes = 0;
        const write = target.write.bind(target);
        target.write = (bytes, options) => {
            if (++writes > 2) throw new Error('killed');
            return write(bytes, options);
        };
        expect(() => writeTakeMedia(take, scanned, target)).toThrow('killed');
        expect(parseMediaHeader(target.bytes.subarray(0, 4096))).toBeNull();
    });

    it('refuses a file that is not a take', () => {
        const file = new MemTakeFile();
        file.write(new Uint8Array(200), { at: 0 });
        expect(() => scanTake(file)).toThrow('not a take');
    });
});
