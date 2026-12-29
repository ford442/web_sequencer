/** The render ahead of the render: what a song's envelope followers hear. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModSource } from '@/audio/modulation/model';
import type { FollowerSource, SongModulation, TrackKey } from '@/types';
import { prepareSongParts } from '../followerLevels';
import { createSongParts, type SongPartsOptions } from '../songParts';
import type { StemExportInput } from '../stemExportTypes';

const RATE = 48000;
const loud = { numberOfChannels: 1, length: RATE, sampleRate: RATE, getChannelData: () => new Float32Array(RATE).fill(0.5) } as unknown as AudioBuffer;
const renderDrum = vi.fn((_track: string) => Promise.resolve(loud));
const apply = vi.fn((_track: string, buffer: AudioBuffer) => Promise.resolve(buffer));

vi.mock('../songParts', async (original) => ({
    ...await original<typeof import('../songParts')>(),
    createSongParts: vi.fn((input: StemExportInput) => ({
        input, renderDrum, mixer: { apply },
        timeline: { sequences: Object.fromEntries(['kick', 'snare'].map((track) => [track, { steps: [track === 'kick' ? {} : null] }])) },
    })),
}));

afterEach(() => vi.clearAllMocks());

const follower = (id: string, track: TrackKey, over: Partial<FollowerSource> = {}): FollowerSource => ({
    ...createModSource('follower', id) as FollowerSource, track, gain: 1, destinations: [{ target: 'synthB', parameter: 'mixGain', depth: -0.5 }], ...over,
});
const options: SongPartsOptions = { sampleRate: RATE, useSongMode: false, liveMaster: false };
const prepare = async (sources: SongModulation['sources'], isTrackAudible = () => true) => {
    await prepareSongParts({ modulation: { seed: 1, sources }, isTrackAudible } as unknown as StemExportInput, options);
    return vi.mocked(createSongParts).mock.calls.map(([input]) => input.followerLevels);
};

describe('prepareSongParts', () => {
    it('renders nothing ahead for a song no follower moves', async () => {
        expect(await prepare([createModSource('lfo', 'l'), follower('off', 'kick', { enabled: false })])).toEqual([undefined]);
        expect(renderDrum).not.toHaveBeenCalled();
    });

    it('renders each followed track once, through its strip, and gives each follower its own level', async () => {
        const [, levels] = await prepare([follower('a', 'kick'), follower('b', 'kick', { gain: 0.5 })]);
        expect(renderDrum).toHaveBeenCalledExactlyOnceWith('kick');
        expect(apply).toHaveBeenCalledExactlyOnceWith('kick', loud);
        expect(levels!.get('a')!(0.5)).toBeCloseTo(0.5, 2);
        expect(levels!.get('b')!(0.5)).toBeCloseTo(0.25, 2);
    });

    it('hears nothing from a track that is empty or muted', async () => {
        expect((await prepare([follower('a', 'snare')]))[1]).toEqual(new Map());
        vi.mocked(createSongParts).mockClear();
        expect((await prepare([follower('a', 'kick')], () => false))[1]).toEqual(new Map());
        expect(renderDrum).not.toHaveBeenCalled();
    });
});
