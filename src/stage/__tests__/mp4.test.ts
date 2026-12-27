import { describe, expect, it } from 'vitest';
import { readMp4 } from '../../../tests/helpers/mp4Reader';
import { Mp4Writer, type Mp4AudioTrack, type Mp4VideoTrack } from '../export/mp4';

const VIDEO: Mp4VideoTrack = { codec: 'avc1', width: 1920, height: 1080, fps: 60, description: new Uint8Array([1, 0x64, 0, 42]), color: [1, 13, 1], fullRange: false };
const AAC: Mp4AudioTrack = { codec: 'mp4a', sampleRate: 48000, channels: 2, description: new Uint8Array([0x11, 0x90]), delay: 2112, length: 48000 };
const packet = (seed: number, size = 10 + (seed % 7)) => new Uint8Array(size).fill(seed);
const bytes = async (blob: Blob) => new Uint8Array(await new Response(blob).arrayBuffer());

describe('Mp4Writer', () => {
  it('writes files a reader takes apart again', async () => {
    const writer = new Mp4Writer(VIDEO, AAC);
    for (let i = 0; i < 60; i++) {
      writer.addVideo(packet(i), i, i % 30 === 0);
      if (i % 5 === 0) for (let k = 0; k < 4; k++) writer.addAudio(packet(100 + i + k), 1024);
    }
    const file = await bytes(writer.finish());
    const { order, tracks: [video, audio] } = readMp4(file);
    expect(order).toEqual(['ftyp', 'moov', 'mdat']);
    expect(video).toMatchObject({ kind: 'vide', codec: 'avc1', duration: 1, start: 0 });
    expect([...video.config]).toEqual([1, 0x64, 0, 42]);
    video.samples.forEach((s, i) => {
      expect(s.time).toBeCloseTo(i / 60, 9);
      expect(s.key).toBe(i % 30 === 0);
      expect(file.subarray(s.offset, s.offset + s.size)).toEqual(packet(i));
    });
    expect(audio).toMatchObject({ kind: 'soun', codec: 'mp4a', duration: 1 });
    // What the encoder put in front of the sound is cut: the first packet starts before zero.
    expect(audio.samples).toHaveLength(48);
    expect(audio.samples[0].time).toBeCloseTo(-2112 / 48000, 9);
    expect(audio.samples[1].time - audio.samples[0].time).toBeCloseTo(1024 / 48000, 9);
    expect(file.subarray(audio.samples[5].offset, audio.samples[5].offset + audio.samples[5].size)).toEqual(packet(106));
    // The AudioSpecificConfig is the innermost descriptor of `esds`.
    expect([...audio.config].join()).toContain('5,2,17,144');
  });

  it('keeps the times of reordered frames', async () => {
    const writer = new Mp4Writer({ ...VIDEO, fps: 30 }, null);
    [0, 3, 1, 2, 6, 4, 5].forEach((frame) => writer.addVideo(packet(frame), frame, frame === 0));
    const { tracks: [video] } = readMp4(await bytes(writer.finish()));
    expect(video.samples.map((s) => Math.round(s.time * 30))).toEqual([0, 3, 1, 2, 6, 4, 5]);
  });

  it('says how a VP9 and Opus file is coded', async () => {
    const writer = new Mp4Writer({ ...VIDEO, codec: 'vp09', description: undefined, profile: 0, level: 41 }, { ...AAC, codec: 'Opus', description: undefined, delay: 312 });
    writer.addVideo(packet(1), 0, true);
    writer.addAudio(packet(2), 960);
    const { tracks: [video, audio] } = readMp4(await bytes(writer.finish()));
    expect(video.codec).toBe('vp09');
    expect([...video.config]).toEqual([1, 0, 0, 0, 0, 41, 0x82, 1, 13, 1, 0, 0]);
    expect(audio.codec).toBe('Opus');
    expect([...audio.config]).toEqual([0, 2, 312 >> 8, 312 & 255, 0, 0, 0xbb, 0x80, 0, 0, 0]);
  });
});
