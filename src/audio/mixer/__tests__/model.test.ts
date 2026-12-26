import { describe, expect, it } from 'vitest';
import {
    MIX_TRACK_KEYS, NEUTRAL_MIXER, NEUTRAL_STRIP, faderGain, isNeutralStrip, normalizeMixer, withStrip,
} from '../model';
import { normalizeLoadedSong } from '@/hooks/useSongStorage/migrate';
import type { SavedSongData } from '@/types';

describe('mixer model', () => {
    it('every channel has a strip, and a neutral one asks for no nodes', () => {
        expect(Object.keys(NEUTRAL_MIXER)).toEqual(MIX_TRACK_KEYS);
        expect(MIX_TRACK_KEYS).toHaveLength(16);
        expect(isNeutralStrip(NEUTRAL_STRIP)).toBe(true);
        // Moving a band that is at 0 dB, or muting, changes no audio path.
        expect(isNeutralStrip(withStrip(NEUTRAL_MIXER, 'kick', { eq: { lowFreq: 60 }, mute: true, solo: true }).kick)).toBe(true);
        for (const patch of [{ gainDb: 1 }, { pan: 0.1 }, { reverbSend: 0.1 }, { delaySend: 0.1 }, { eq: { highGain: -1 } }]) {
            expect(isNeutralStrip(withStrip(NEUTRAL_MIXER, 'kick', patch).kick)).toBe(false);
        }
    });

    it('the fader is unity at 0 and off at the bottom', () => {
        expect(faderGain(0)).toBe(1);
        expect(faderGain(-6)).toBeCloseTo(0.501, 3);
        expect(faderGain(-60)).toBe(0);
    });

    it('an edit that changes nothing keeps the identity; the other strips always do', () => {
        const a = withStrip(NEUTRAL_MIXER, 'kick', { gainDb: -3 });
        expect(withStrip(a, 'kick', { gainDb: -3, eq: {} })).toBe(a);
        expect(a.snare).toBe(NEUTRAL_MIXER.snare);
    });

    it('normalises what a file can hold', () => {
        const mixer = normalizeMixer({
            kick: { gainDb: 99, pan: 'left', eq: { lowGain: -400, lowFreq: Number.NaN }, reverbSend: 2, mute: 1 },
            'audio-1': { gainDb: -6, pan: 1, delaySend: 0.5, solo: true },
            nobody: { gainDb: 1 },
        });
        expect(mixer.kick).toEqual({ ...NEUTRAL_STRIP, gainDb: 6, eq: { ...NEUTRAL_STRIP.eq, lowGain: -18 }, reverbSend: 1 });
        // An audio track's fader and pan are AudioTrack.gainDb / .pan.
        expect(mixer['audio-1']).toEqual({ ...NEUTRAL_STRIP, delaySend: 0.5, solo: true });
        expect(Object.keys(mixer)).toEqual(MIX_TRACK_KEYS);
        for (const bad of [undefined, null, 'x', [], {}]) expect(normalizeMixer(bad)).toBe(NEUTRAL_MIXER);
    });
});

describe('v6 → v7', () => {
    it('a v6 song loads with neutral strips and nothing muted, whatever was open before', () => {
        const before = { mixer: withStrip(NEUTRAL_MIXER, 'kick', { mute: true, gainDb: -9 }) };
        const v6 = { version: 6, tempo: 120 } as unknown as SavedSongData;
        expect(normalizeLoadedSong(v6, before).mixer).toBe(NEUTRAL_MIXER);
    });

    it('a v7 song keeps mute, solo, EQ and sends through JSON', () => {
        const mixer = withStrip(withStrip(NEUTRAL_MIXER, 'kick', { mute: true, eq: { lowGain: 6 } }), 'audio-2', { solo: true, reverbSend: 0.3 });
        const saved = JSON.parse(JSON.stringify({ version: 7, tempo: 120, mixer })) as SavedSongData;
        expect(normalizeLoadedSong(saved, {}).mixer).toEqual(mixer);
    });
});
