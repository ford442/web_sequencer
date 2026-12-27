/**
 * A small MP4 writer for one video and one audio track that are already
 * encoded (docs/adr/0003-video-muxer.md says why it is ours).
 *
 * `moov` goes first, so a clip starts playing before it has downloaded. Sample
 * times are exact fractions: the video timescale is a multiple of the frame
 * rate and the audio one is the sample rate. What an encoder adds in front of
 * the sound (AAC priming, Opus pre-skip) is cut by an edit list.
 */

export interface Mp4VideoTrack {
  codec: 'avc1' | 'vp09';
  width: number;
  height: number;
  fps: number;
  /** `avcC` record of H.264; built from `profile` and `level` for VP9. */
  description?: Uint8Array;
  profile?: number;
  level?: number;
  /** ISO 23001-8 codes: primaries, transfer, matrix. */
  color: readonly [number, number, number];
  fullRange: boolean;
}

export interface Mp4AudioTrack {
  codec: 'mp4a' | 'Opus';
  sampleRate: number;
  channels: number;
  /** AudioSpecificConfig (AAC). */
  description?: Uint8Array;
  /** Samples the decoder puts out before the sound starts. */
  delay: number;
  /** Samples of sound, without the delay. */
  length: number;
}

interface Sample {
  size: number;
  /** In the track's timescale. */
  duration: number;
  /** Presentation minus decode time. */
  shift: number;
  key: boolean;
}

interface TrackState {
  samples: Sample[];
  /** First sample index and file position (from the start of `mdat`'s data) of each run of samples. */
  chunks: { first: number; at: number }[];
}

type Part = Uint8Array | readonly number[];

const TICKS_PER_FRAME = 512;
/** Bytes held in memory before they are handed to a Blob, which may live on disk. */
const FOLD_BYTES = 8 * 1024 * 1024;

const u16 = (v: number): number[] => [(v >>> 8) & 255, v & 255];
const u32 = (v: number): number[] => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const u64 = (v: number): number[] => [...u32(Math.floor(v / 0x100000000)), ...u32(v >>> 0)];
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const zeros = (n: number): number[] => new Array<number>(n).fill(0);

function concat(parts: readonly Part[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function box(type: string, ...parts: Part[]): Uint8Array<ArrayBuffer> {
  const body = concat(parts);
  return concat([u32(body.length + 8), ascii(type), body]);
}

const fullBox = (type: string, version: number, flags: number, ...parts: Part[]): Uint8Array<ArrayBuffer> =>
  box(type, [version, ...u32(flags).slice(1)], ...parts);

const MATRIX = [...u32(0x10000), ...zeros(12), ...u32(0x10000), ...zeros(12), ...u32(0x40000000)];

/** `[count, value]` for each run of equal neighbours, as a table body. */
function runTable(values: readonly number[]): Uint8Array {
  const runs: [number, number][] = [];
  for (const v of values) {
    const last = runs[runs.length - 1];
    if (last?.[1] === v) last[0]++;
    else runs.push([1, v]);
  }
  return concat([u32(runs.length), ...runs.map(([count, v]) => [...u32(count), ...u32(v)])]);
}

function numbers(values: readonly number[], write: (v: number) => number[] = u32): Uint8Array {
  return concat([u32(values.length), ...values.map(write)]);
}

/** MPEG-4 descriptor with a one-byte length (all of ours are short). */
const descriptor = (tag: number, ...parts: Part[]): Uint8Array => {
  const body = concat(parts);
  return concat([[tag, body.length], body]);
};

export class Mp4Writer {
  private readonly videoTrack: Mp4VideoTrack;
  private readonly audioTrack: Mp4AudioTrack | null;
  private readonly video: TrackState = { samples: [], chunks: [] };
  private readonly audio: TrackState = { samples: [], chunks: [] };
  private lastTrack: TrackState | null = null;
  private blobs: Blob[] = [];
  private pending: Uint8Array<ArrayBuffer>[] = [];
  private pendingBytes = 0;
  private dataBytes = 0;

  constructor(video: Mp4VideoTrack, audio: Mp4AudioTrack | null) {
    this.videoTrack = video;
    this.audioTrack = audio;
  }

  private append(track: TrackState, data: Uint8Array<ArrayBuffer>, sample: Omit<Sample, 'size'>): void {
    if (this.lastTrack !== track) track.chunks.push({ first: track.samples.length, at: this.dataBytes });
    this.lastTrack = track;
    track.samples.push({ ...sample, size: data.length });
    this.pending.push(data);
    this.pendingBytes += data.length;
    this.dataBytes += data.length;
    if (this.pendingBytes >= FOLD_BYTES) this.fold();
  }

  private fold(): void {
    this.blobs.push(new Blob(this.pending));
    this.pending = [];
    this.pendingBytes = 0;
  }

  /** Frames come in decode order; `frame` is the picture's number in the clip. */
  addVideo(data: Uint8Array<ArrayBuffer>, frame: number, key: boolean): void {
    this.append(this.video, data, { duration: TICKS_PER_FRAME, shift: (frame - this.video.samples.length) * TICKS_PER_FRAME, key });
  }

  /** `duration` in samples. */
  addAudio(data: Uint8Array<ArrayBuffer>, duration: number): void {
    this.append(this.audio, data, { duration, shift: 0, key: true });
  }

  finish(): Blob {
    this.fold();
    const ftyp = box('ftyp', ascii('isom'), u32(0x200), ascii('isomiso2mp41'));
    const wide = this.dataBytes > 0xf0000000;
    const header = wide ? [...u32(1), ...ascii('mdat'), ...u64(this.dataBytes + 16)] : [...u32(this.dataBytes + 8), ...ascii('mdat')];
    // Chunk positions depend on the size of the box that holds them, not on their values.
    const size = this.moov(0, wide).length;
    const moov = this.moov(ftyp.length + size + header.length, wide);
    return new Blob([ftyp, moov, new Uint8Array(header), ...this.blobs], { type: 'video/mp4' });
  }

  private moov(dataAt: number, wide: boolean): Uint8Array<ArrayBuffer> {
    const { videoTrack: v, audioTrack: a } = this;
    const scale = v.fps * TICKS_PER_FRAME;
    const videoTicks = this.video.samples.length * TICKS_PER_FRAME;
    const audioTicks = a ? Math.round((a.length / a.sampleRate) * scale) : 0;
    const table = (track: TrackState): Uint8Array => this.sampleTable(track, dataAt, wide);
    // A reordering encoder shows a picture after later ones were decoded: start late by that much.
    const late = Math.max(0, ...minMax(this.video.samples.map((s) => -s.shift)));
    const tracks = [
      box('trak', tkhd(1, videoTicks, v.width, v.height, 0), ...(late > 0 ? [edit(videoTicks, late)] : []), box('mdia',
        mdhd(scale, videoTicks), hdlr('vide'), box('minf',
          fullBox('vmhd', 0, 1, zeros(8)), DATA_INFO, box('stbl',
            fullBox('stsd', 0, 0, u32(1), videoEntry(v)), table(this.video),
            ...(late > 0 ? [fullBox('ctts', 0, 0, runTable(this.video.samples.map((s) => s.shift + late)))] : []),
            fullBox('stss', 0, 0, numbers(this.video.samples.flatMap((s, i) => (s.key ? [i + 1] : [])))))))),
    ];
    if (a) {
      tracks.push(box('trak', tkhd(2, audioTicks, 0, 0, 0x0100), edit(audioTicks, a.delay), box('mdia',
        mdhd(a.sampleRate, this.audio.samples.reduce((sum, s) => sum + s.duration, 0)), hdlr('soun'), box('minf',
          fullBox('smhd', 0, 0, zeros(4)), DATA_INFO, box('stbl',
            fullBox('stsd', 0, 0, u32(1), audioEntry(a)), table(this.audio))))));
    }
    return box('moov',
      fullBox('mvhd', 0, 0, zeros(8), u32(scale), u32(Math.max(videoTicks, audioTicks)), u32(0x10000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(tracks.length + 1)),
      ...tracks);
  }

  private sampleTable({ samples, chunks }: TrackState, dataAt: number, wide: boolean): Uint8Array {
    const perChunk = chunks.map((c, i) => (chunks[i + 1]?.first ?? samples.length) - c.first);
    const toChunk: number[][] = [];
    perChunk.forEach((count, i) => {
      if (i === 0 || perChunk[i - 1] !== count) toChunk.push([...u32(i + 1), ...u32(count), ...u32(1)]);
    });
    return concat([
      fullBox('stts', 0, 0, runTable(samples.map((s) => s.duration))),
      fullBox('stsc', 0, 0, u32(toChunk.length), ...toChunk),
      fullBox('stsz', 0, 0, u32(0), numbers(samples.map((s) => s.size))),
      fullBox(wide ? 'co64' : 'stco', 0, 0, numbers(chunks.map((c) => c.at + dataAt), wide ? u64 : u32)),
    ]);
  }
}

/** Without spreading: a long clip has more samples than a call takes arguments. */
function minMax(values: readonly number[]): [number, number] {
  return values.reduce<[number, number]>(([lo, hi], v) => [Math.min(lo, v), Math.max(hi, v)], [0, 0]);
}

const DATA_INFO = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));

const tkhd = (id: number, ticks: number, width: number, height: number, volume: number): Uint8Array =>
  fullBox('tkhd', 0, 3, zeros(8), u32(id), zeros(4), u32(ticks), zeros(12), u16(volume), zeros(2), MATRIX, u16(width), zeros(2), u16(height), zeros(2));

const edit = (ticks: number, from: number): Uint8Array =>
  box('edts', fullBox('elst', 0, 0, u32(1), u32(ticks), u32(from), u32(0x10000)));

const mdhd = (scale: number, ticks: number): Uint8Array => fullBox('mdhd', 0, 0, zeros(8), u32(scale), u32(ticks), u16(0x55c4), zeros(2));

const hdlr = (kind: string): Uint8Array => fullBox('hdlr', 0, 0, zeros(4), ascii(kind), zeros(12), ascii('Hyphon'), [0]);

function videoEntry(v: Mp4VideoTrack): Uint8Array {
  const config = v.codec === 'avc1'
    ? box('avcC', v.description ?? [])
    // 8 bit, 4:2:0 (co-located), then colour as in `colr`.
    : fullBox('vpcC', 1, 0, [v.profile ?? 0, v.level ?? 41, (8 << 4) | (1 << 1) | Number(v.fullRange), ...v.color, 0, 0]);
  return box(v.codec, zeros(6), u16(1), zeros(16), u16(v.width), u16(v.height), u32(0x480000), u32(0x480000), zeros(4), u16(1), zeros(32), u16(24), u16(0xffff),
    config, box('colr', ascii('nclx'), ...v.color.map(u16), [v.fullRange ? 0x80 : 0]));
}

function audioEntry(a: Mp4AudioTrack): Uint8Array {
  const config = a.codec === 'Opus'
    ? box('dOps', [0, a.channels], u16(a.delay), u32(a.sampleRate), u16(0), [0])
    : fullBox('esds', 0, 0, descriptor(3, u16(2), [0],
      descriptor(4, [0x40, 0x15], zeros(11), descriptor(5, a.description ?? [])), descriptor(6, [2])));
  return box(a.codec, zeros(6), u16(1), zeros(8), u16(a.channels), u16(16), zeros(4), u16(a.sampleRate), zeros(2), config);
}
