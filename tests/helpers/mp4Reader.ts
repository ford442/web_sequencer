/**
 * Reads the MP4s STAGE writes back into timed samples, from the tables a player
 * uses (ISO/IEC 14496-12). Written against the standard, not against the writer.
 */
export interface Mp4Sample {
  /** Seconds, after the edit list. */
  time: number;
  key: boolean;
  offset: number;
  size: number;
}

export interface Mp4Track {
  kind: 'vide' | 'soun';
  codec: string;
  /** Seconds, from the track header. */
  duration: number;
  /** Media time the edit list starts at, in seconds. */
  start: number;
  samples: Mp4Sample[];
  /** Body of the codec configuration box (`avcC`, `vpcC`, `dOps`, `esds`). */
  config: Uint8Array;
}

interface Box {
  type: string;
  start: number;
  end: number;
}

export function readMp4(file: Uint8Array): { order: string[]; tracks: Mp4Track[] } {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const u32 = (at: number): number => view.getUint32(at);
  const u64 = (at: number): number => u32(at) * 2 ** 32 + u32(at + 4);
  const name = (at: number): string => String.fromCharCode(...file.subarray(at, at + 4));
  const boxes = (start: number, end: number): Box[] => {
    const out: Box[] = [];
    for (let at = start; at + 8 <= end;) {
      const wide = u32(at) === 1;
      const size = wide ? u64(at + 8) : u32(at);
      if (size < 8 || at + size > end) throw new Error(`box ${name(at + 4)} at ${at} runs past its parent`);
      out.push({ type: name(at + 4), start: at + (wide ? 16 : 8), end: at + size });
      at += size;
    }
    return out;
  };
  const find = (parent: Box, ...path: string[]): Box | null => {
    let box: Box | null = parent;
    for (const type of path) box = box && (boxes(box.start, box.end).find((b) => b.type === type) ?? null);
    return box;
  };
  const need = (parent: Box, ...path: string[]): Box => {
    const box = find(parent, ...path);
    if (!box) throw new Error(`no ${path.join('/')}`);
    return box;
  };
  /** Rows of a full box with a count, `width` 32-bit numbers each. */
  const rows = (box: Box, width: number, skip = 4): number[][] =>
    Array.from({ length: u32(box.start + skip) }, (_, i) => Array.from({ length: width }, (__, k) => u32(box.start + skip + 4 + (i * width + k) * 4)));
  const expand = (runs: number[][]): number[] => runs.flatMap(([count, value]) => new Array<number>(count).fill(value));

  const top = boxes(0, file.length);
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) throw new Error('no moov');
  const movieScale = u32(need(moov, 'mvhd').start + 12);
  const tracks = boxes(moov.start, moov.end).filter((b) => b.type === 'trak').map((trak): Mp4Track => {
    const kind = name(need(trak, 'mdia', 'hdlr').start + 8) as Mp4Track['kind'];
    const scale = u32(need(trak, 'mdia', 'mdhd').start + 12);
    const stbl = need(trak, 'mdia', 'minf', 'stbl');
    const elst = find(trak, 'edts', 'elst');
    const start = elst ? u32(elst.start + 12) / scale : 0;
    const durations = expand(rows(need(stbl, 'stts'), 2));
    const sizes = rows(need(stbl, 'stsz'), 1, 8).map(([size]) => size);
    if (durations.length !== sizes.length) throw new Error(`stts has ${durations.length} samples, stsz ${sizes.length}`);
    const ctts = find(stbl, 'ctts');
    const shifts = ctts ? expand(rows(ctts, 2)) : [];
    const stss = find(stbl, 'stss');
    const keys = stss && new Set(rows(stss, 1).map(([n]) => n - 1));
    const wide = find(stbl, 'co64');
    const chunks = wide ? rows(wide, 2).map(([hi, lo]) => hi * 2 ** 32 + lo) : rows(need(stbl, 'stco'), 1).map(([at]) => at);
    const runs = rows(need(stbl, 'stsc'), 3);
    const samples: Mp4Sample[] = [];
    let decode = 0;
    chunks.forEach((chunk, i) => {
      const perChunk = runs.filter(([first]) => first <= i + 1).at(-1)?.[1] ?? 0;
      let offset = chunk;
      for (let k = 0; k < perChunk; k++) {
        const n = samples.length;
        samples.push({ time: (decode + (shifts[n] ?? 0)) / scale - start, key: keys ? keys.has(n) : true, offset, size: sizes[n] });
        offset += sizes[n];
        decode += durations[n];
      }
    });
    if (samples.length !== sizes.length) throw new Error(`the chunks hold ${samples.length} samples of ${sizes.length}`);
    const [entry] = boxes(need(stbl, 'stsd').start + 8, need(stbl, 'stsd').end);
    const config = boxes(entry.start + (kind === 'vide' ? 78 : 28), entry.end)[0];
    return { kind, codec: entry.type, duration: u32(need(trak, 'tkhd').start + 20) / movieScale, start, samples, config: file.subarray(config.start, config.end) };
  });
  return { order: top.map((b) => b.type), tracks };
}
