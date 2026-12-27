import { afterEach, describe, expect, it, vi } from 'vitest';
import { chooseAudioCodec, chooseVideoCodec, videoExportGap } from '../export/codecs';

const supporting = (...codecs: string[]) => ({
  isConfigSupported: (config: { codec: string }) => Promise.resolve({ supported: codecs.some((c) => config.codec.startsWith(c)), config }),
});

afterEach(() => vi.unstubAllGlobals());

describe('codec choice', () => {
  it('prefers H.264 and AAC, which open everywhere', async () => {
    vi.stubGlobal('VideoEncoder', supporting('avc1', 'vp09'));
    vi.stubGlobal('AudioEncoder', supporting('mp4a', 'opus'));
    expect(await chooseVideoCodec(1080, 1920, 60)).toMatchObject({ label: 'H.264', config: { avc: { format: 'avc' }, width: 1080, height: 1920 } });
    expect((await chooseAudioCodec())?.label).toBe('AAC');
  });

  it('takes what the browser has', async () => {
    vi.stubGlobal('VideoEncoder', supporting('avc1.42', 'vp09'));
    expect((await chooseVideoCodec(1920, 1080, 30))?.config.codec).toBe('avc1.42002a');
    vi.stubGlobal('VideoEncoder', supporting('vp09'));
    vi.stubGlobal('AudioEncoder', supporting('opus'));
    expect((await chooseVideoCodec(1920, 1080, 30))?.label).toBe('VP9');
    expect((await chooseAudioCodec())?.label).toBe('Opus');
  });

  it('says so when there is none', async () => {
    vi.stubGlobal('VideoEncoder', { isConfigSupported: () => Promise.reject(new TypeError('no')) });
    vi.stubGlobal('AudioEncoder', undefined);
    expect(await chooseVideoCodec(1920, 1080, 30)).toBeNull();
    expect(await chooseAudioCodec()).toBeNull();
    vi.stubGlobal('VideoEncoder', undefined);
    expect(videoExportGap()).toMatch(/no video encoder/);
  });
});
