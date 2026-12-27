/** Which codecs this browser can encode an MP4 with, asked and never assumed. */

export interface VideoChoice {
  label: string;
  config: VideoEncoderConfig;
}

export interface AudioChoice {
  label: string;
  codec: 'mp4a' | 'Opus';
  config: AudioEncoderConfig;
}

export const EXPORT_SAMPLE_RATE = 48000;
const AUDIO_BITRATE = 192_000;
/** H.264 opens everywhere, so it is asked for first; VP9 is what a build without it has. Level 4.2 / 4.1 hold 1080p60. */
const VIDEO_CODECS = [
  { label: 'H.264', codecs: ['avc1.64002a', 'avc1.4d002a', 'avc1.42002a'] },
  { label: 'VP9', codecs: ['vp09.00.41.08'] },
] as const;

/** Bits per pixel per frame: generous, because every site compresses the clip again. */
const BITS_PER_PIXEL = 0.12;

export async function chooseVideoCodec(width: number, height: number, fps: number): Promise<VideoChoice | null> {
  for (const { label, codecs } of VIDEO_CODECS) {
    for (const codec of codecs) {
      const config: VideoEncoderConfig = {
        codec, width, height, framerate: fps, bitrate: Math.round(width * height * fps * BITS_PER_PIXEL), latencyMode: 'quality',
        ...(codec.startsWith('avc1') ? { avc: { format: 'avc' } } : {}),
      };
      const support = await VideoEncoder.isConfigSupported(config).catch(() => null);
      if (support?.supported) return { label, config };
    }
  }
  return null;
}

export async function chooseAudioCodec(): Promise<AudioChoice | null> {
  if (typeof AudioEncoder === 'undefined') return null;
  const base = { sampleRate: EXPORT_SAMPLE_RATE, numberOfChannels: 2, bitrate: AUDIO_BITRATE };
  const choices: AudioChoice[] = [
    { label: 'AAC', codec: 'mp4a', config: { ...base, codec: 'mp4a.40.2' } },
    { label: 'Opus', codec: 'Opus', config: { ...base, codec: 'opus' } },
  ];
  for (const choice of choices) {
    const support = await AudioEncoder.isConfigSupported(choice.config).catch(() => null);
    if (support?.supported) return choice;
  }
  return null;
}

/** Why there is no video export here, or null when there is. */
export function videoExportGap(): string | null {
  return typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined' || typeof OffscreenCanvas === 'undefined'
    ? 'This browser has no video encoder (WebCodecs VideoEncoder), so it cannot make a video file. Chrome, Edge, Safari 16.4+ and Firefox 130+ can.'
    : null;
}
