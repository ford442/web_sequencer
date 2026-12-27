/** The sound track: PCM → packets, and how late the decoder will be with them. */
import { EXPORT_SAMPLE_RATE, type AudioChoice } from './codecs';

export interface AudioPacket {
  data: Uint8Array<ArrayBuffer>;
  /** Samples. */
  duration: number;
}

export interface EncodedAudio {
  packets: AudioPacket[];
  description?: Uint8Array;
}

const BLOCK = 4800;

export const bytesOf = (source: AllowSharedBufferSource): Uint8Array<ArrayBuffer> =>
  ArrayBuffer.isView(source) ? new Uint8Array(source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength) as ArrayBuffer) : new Uint8Array((source as ArrayBuffer).slice(0));

export async function encodeAudio(choice: AudioChoice, channels: readonly Float32Array[], signal?: AbortSignal): Promise<EncodedAudio> {
  const packets: AudioPacket[] = [];
  let description: Uint8Array | undefined;
  let failure: Error | null = null;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      packets.push({ data, duration: Math.round(((chunk.duration ?? 0) * EXPORT_SAMPLE_RATE) / 1e6) });
      if (meta?.decoderConfig?.description) description = bytesOf(meta.decoderConfig.description);
    },
    error: (e) => {
      failure = e;
    },
  });
  try {
    encoder.configure(choice.config);
    const length = channels[0].length;
    for (let at = 0; at < length; at += BLOCK) {
      signal?.throwIfAborted();
      if (failure) throw failure as Error;
      const frames = Math.min(BLOCK, length - at);
      const planar = new Float32Array(frames * 2);
      planar.set(channels[0].subarray(at, at + frames), 0);
      planar.set((channels[1] ?? channels[0]).subarray(at, at + frames), frames);
      const data = new AudioData({
        format: 'f32-planar', sampleRate: EXPORT_SAMPLE_RATE, numberOfFrames: frames, numberOfChannels: 2,
        timestamp: Math.round((at / EXPORT_SAMPLE_RATE) * 1e6), data: planar,
      });
      encoder.encode(data);
      data.close();
    }
    await encoder.flush();
    if (failure) throw failure as Error;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
  return { packets, description };
}

/** AAC-LC frames are 1024 samples, and one of them is the least an encoder primes with. */
const USUAL_AAC_PRIMING = 1024;

/**
 * How many samples late the decoder puts the sound out. Opus says so in its
 * header. AAC does not, and encoders differ (1024 to 2112 samples, up to 44
 * ms), so it is measured: encode a click, decode it, see where it went.
 */
export async function measureAudioDelay(choice: AudioChoice, encoded: EncodedAudio): Promise<number> {
  if (choice.codec === 'Opus') {
    const head = encoded.description;
    return head && head.length >= 12 ? head[10] | (head[11] << 8) : 312;
  }
  if (typeof AudioDecoder === 'undefined') return USUAL_AAC_PRIMING;
  const clickAt = 12_000;
  const click = new Float32Array(24_000);
  click[clickAt] = 0.9;
  const test = await encodeAudio(choice, [click]);
  let position = 0;
  let peak = 0;
  let peakAt = -1;
  const decoder = new AudioDecoder({
    output: (data) => {
      const pcm = new Float32Array(data.numberOfFrames);
      data.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
      pcm.forEach((v, i) => {
        if (Math.abs(v) > peak) {
          peak = Math.abs(v);
          peakAt = position + i;
        }
      });
      position += data.numberOfFrames;
      data.close();
    },
    error: () => undefined,
  });
  try {
    decoder.configure({ codec: choice.config.codec, sampleRate: EXPORT_SAMPLE_RATE, numberOfChannels: 2, description: test.description });
    test.packets.forEach(({ data }, i) => decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: i * 21_333, data })));
    await decoder.flush();
  } catch {
    return USUAL_AAC_PRIMING;
  } finally {
    if (decoder.state !== 'closed') decoder.close();
  }
  const delay = peakAt - clickAt;
  return peakAt >= 0 && delay >= 0 && delay < 4096 ? delay : USUAL_AAC_PRIMING;
}
