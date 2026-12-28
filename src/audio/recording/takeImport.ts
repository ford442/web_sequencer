/**
 * A finished take as media (#1812): the interleaved WAV in `takes/` becomes the
 * planar, content-addressed file the media store keeps (`media/<sha256>.f32`)
 * and its waveform peaks. Runs in the take writer worker, a chunk at a time, so
 * neither the page nor the worker ever holds the take.
 *
 * The file's name is the hash of its contents, so the take is read twice: once
 * to hash it (and build the peaks), once to write it. The header goes in last:
 * a file a closed tab left half written has none, so the store reads it as
 * missing and the next import writes it again.
 */
import { channelByteRange, mediaPreamble, parseMediaHeader, type MediaHeader } from '@/audio/media/mediaFile';
import { PeakBuilder, type PeakPyramid } from '@/audio/media/peaks';
import { Sha256 } from '@/utils/sha256';
import type { TakeSyncFile } from './takeFileWriter';
import { TAKE_DATA_OFFSET, TAKE_HEADER_BYTES, blockAlign, framesInFile, parseTakeHeader, type TakeFormat } from './wavTakeFile';

/** Frames read at a time. */
const CHUNK_FRAMES = 1 << 16;

export interface ScannedTake {
    mediaId: string;
    header: MediaHeader;
    peaks: PeakPyramid;
}

/** The take's audio, planar, in chunks. The arrays are reused from chunk to chunk. */
function* chunks(file: TakeSyncFile, format: TakeFormat, frames: number): Generator<{ from: number; planar: Float32Array<ArrayBuffer>[] }> {
    const { channels } = format;
    const align = blockAlign(format);
    const bytes = new Uint8Array(CHUNK_FRAMES * align);
    const interleaved = new Float32Array(bytes.buffer);
    const store = Array.from({ length: channels }, () => new Float32Array(CHUNK_FRAMES));
    for (let from = 0; from < frames; from += CHUNK_FRAMES) {
        const n = Math.min(CHUNK_FRAMES, frames - from);
        const want = bytes.subarray(0, n * align);
        if (file.read(want, { at: TAKE_DATA_OFFSET + from * align }) < want.length) throw new Error('the take is shorter than its header says');
        for (let c = 0; c < channels; c++) for (let i = 0; i < n; i++) store[c][i] = interleaved[i * channels + c];
        yield { from, planar: store.map((ch) => ch.subarray(0, n)) };
    }
}

const bytesOf = (samples: Float32Array<ArrayBuffer>) => new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);

/** What the take will be in the media store. Throws when the file is not a take this build wrote. */
export function scanTake(file: TakeSyncFile): ScannedTake {
    const head = new Uint8Array(TAKE_HEADER_BYTES);
    const format = file.read(head, { at: 0 }) === TAKE_HEADER_BYTES ? parseTakeHeader(head) : null;
    if (!format) throw new Error('not a take this build wrote');
    const frames = framesInFile(format, file.getSize());
    const preamble = mediaPreamble(format.sampleRate, format.channels, frames);
    const header = parseMediaHeader(preamble);
    if (!header) throw new Error('the take has no format the media store reads');
    const hash = new Sha256().update(preamble);
    const peaks = new PeakBuilder(format.channels, frames);
    // Planar: all of channel 0 is hashed before any of channel 1.
    for (let c = 0; c < format.channels; c++) {
        for (const { planar } of chunks(file, format, frames)) {
            hash.update(bytesOf(planar[c]));
            if (c === 0) peaks.push(planar);
        }
    }
    return { mediaId: hash.hex(), header, peaks: peaks.finish() };
}

/** Write the media file of a scanned take. */
export function writeTakeMedia(take: TakeSyncFile, { header }: ScannedTake, target: TakeSyncFile): void {
    const write = (bytes: Uint8Array, at: number) => {
        if (target.write(bytes, { at }) < bytes.length) throw new Error('the browser is out of storage for this site');
    };
    target.truncate(0);
    for (const { from, planar } of chunks(take, header, header.frames)) {
        planar.forEach((samples, c) => write(bytesOf(samples), channelByteRange(header, c, from, samples.length)[0]));
    }
    target.flush();
    write(mediaPreamble(header.sampleRate, header.channels, header.frames), 0);
    target.flush();
}
