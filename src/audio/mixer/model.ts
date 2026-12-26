/**
 * The mixing console's data (#1796, song v7): pure functions over `SongMixer`,
 * the value `mixerStore` holds and the project doc binds as `mixer`.
 *
 * Every channel always has a strip — the eight sequencer tracks and the eight
 * audio track slots — so two people editing one strip merge field by field
 * instead of one replacing the other's whole strip.
 *
 * An audio track's fader and pan stay where they have been since v6
 * (`AudioTrack.gainDb` / `.pan`, applied per voice in the clip worklet, so a
 * v6 song sounds the same to the bit). Its strip here carries the EQ, the
 * sends, mute and solo; `gainDb` and `pan` are held at 0.
 */

import { AUDIO_TRACK_KEYS, TRACK_KEYS } from '@/constants/song';
import type { AudioTrackKey, Eq4Settings, MixTrackKey, MixerStrip, SongMixer } from '@/types/song';
import { clamp } from '@/utils/math';

/** Every channel, in console order. */
export const MIX_TRACK_KEYS: readonly MixTrackKey[] = [...TRACK_KEYS, ...AUDIO_TRACK_KEYS];

/** Fader range in dB. The bottom is off, not -60 dB. */
export const MIX_GAIN_DB_RANGE = [-60, 6] as const;
export const EQ_GAIN_DB_RANGE = [-18, 18] as const;
export const EQ_FREQ_RANGE = [20, 20000] as const;
export const EQ_Q_RANGE = [0.1, 10] as const;

/** Flat: every band at 0 dB, parked at a useful frequency. */
export const DEFAULT_EQ4: Readonly<Eq4Settings> = Object.freeze({
    lowFreq: 100,
    lowGain: 0,
    lowMidFreq: 400,
    lowMidGain: 0,
    lowMidQ: 1,
    highMidFreq: 2500,
    highMidGain: 0,
    highMidQ: 1,
    highFreq: 8000,
    highGain: 0,
});

/** Range of each EQ field. Frequencies and Qs are edited and automated on a log scale. */
export const EQ4_RANGES: Readonly<Record<keyof Eq4Settings, readonly [number, number]>> = {
    lowFreq: EQ_FREQ_RANGE,
    lowGain: EQ_GAIN_DB_RANGE,
    lowMidFreq: EQ_FREQ_RANGE,
    lowMidGain: EQ_GAIN_DB_RANGE,
    lowMidQ: EQ_Q_RANGE,
    highMidFreq: EQ_FREQ_RANGE,
    highMidGain: EQ_GAIN_DB_RANGE,
    highMidQ: EQ_Q_RANGE,
    highFreq: EQ_FREQ_RANGE,
    highGain: EQ_GAIN_DB_RANGE,
};

const EQ4_KEYS = Object.keys(DEFAULT_EQ4) as (keyof Eq4Settings)[];

export const NEUTRAL_STRIP: Readonly<MixerStrip> = Object.freeze({
    gainDb: 0,
    pan: 0,
    eq: DEFAULT_EQ4,
    reverbSend: 0,
    delaySend: 0,
    mute: false,
    solo: false,
});

export const NEUTRAL_MIXER: SongMixer = Object.freeze(
    Object.fromEntries(MIX_TRACK_KEYS.map((key) => [key, NEUTRAL_STRIP])),
) as SongMixer;

export function isMixTrackKey(value: unknown): value is MixTrackKey {
    return (MIX_TRACK_KEYS as readonly unknown[]).includes(value);
}

export function isAudioMixTrack(track: MixTrackKey): track is AudioTrackKey {
    return (AUDIO_TRACK_KEYS as readonly string[]).includes(track);
}

/** Linear gain of a fader position; the bottom of the range is silence. */
export function faderGain(gainDb: number): number {
    if (gainDb === 0) return 1;
    return gainDb <= MIX_GAIN_DB_RANGE[0] ? 0 : Math.pow(10, gainDb / 20);
}

export function isFlatEq4(eq: Eq4Settings): boolean {
    return eq.lowGain === 0 && eq.lowMidGain === 0 && eq.highMidGain === 0 && eq.highGain === 0;
}

/** True when the strip changes nothing it passes: no node of it needs to exist. Mute and solo act on notes, not here. */
export function isNeutralStrip(strip: MixerStrip): boolean {
    return strip.gainDb === 0 && strip.pan === 0 && strip.reverbSend === 0 && strip.delaySend === 0 && isFlatEq4(strip.eq);
}

/** The solo mask: with any channel soloed only soloed ones sound, else every unmuted one. */
export function isChannelAudible(mixer: SongMixer, track: MixTrackKey): boolean {
    return MIX_TRACK_KEYS.some((key) => mixer[key].solo) ? mixer[track].solo : !mixer[track].mute;
}

function finite(value: unknown, fallback: number, [min, max]: readonly [number, number]): number {
    return typeof value === 'number' && Number.isFinite(value) ? clamp(value, min, max) : fallback;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export function normalizeEq4(raw: unknown): Eq4Settings {
    const r = isRecord(raw) ? raw : {};
    const out = { ...DEFAULT_EQ4 };
    for (const key of EQ4_KEYS) out[key] = finite(r[key], DEFAULT_EQ4[key], EQ4_RANGES[key]);
    return out;
}

function normalizeStrip(track: MixTrackKey, raw: unknown): MixerStrip {
    if (!isRecord(raw)) return NEUTRAL_STRIP;
    const audio = isAudioMixTrack(track);
    const strip: MixerStrip = {
        gainDb: audio ? 0 : finite(raw.gainDb, 0, MIX_GAIN_DB_RANGE),
        pan: audio ? 0 : finite(raw.pan, 0, [-1, 1]),
        eq: normalizeEq4(raw.eq),
        reverbSend: finite(raw.reverbSend, 0, [0, 1]),
        delaySend: finite(raw.delaySend, 0, [0, 1]),
        mute: raw.mute === true,
        solo: raw.solo === true,
    };
    return stripsEqual(strip, NEUTRAL_STRIP) ? NEUTRAL_STRIP : strip;
}

function stripsEqual(a: MixerStrip, b: MixerStrip): boolean {
    return a === b || (a.gainDb === b.gainDb && a.pan === b.pan && a.reverbSend === b.reverbSend
        && a.delaySend === b.delaySend && a.mute === b.mute && a.solo === b.solo
        && (a.eq === b.eq || EQ4_KEYS.every((key) => a.eq[key] === b.eq[key])));
}

/**
 * A persisted mixer, complete: every channel has a strip, values are in
 * range, unknown channels are dropped. A v6 song has none and gets neutral
 * strips (the v6 → v7 migration). Unedited strips share one object.
 */
export function normalizeMixer(raw: unknown): SongMixer {
    if (!isRecord(raw)) return NEUTRAL_MIXER;
    const strips = MIX_TRACK_KEYS.map((key) => [key, normalizeStrip(key, raw[key])] as const);
    if (strips.every(([, strip]) => strip === NEUTRAL_STRIP)) return NEUTRAL_MIXER;
    return Object.fromEntries(strips) as SongMixer;
}

/** What an edit may change on a strip; EQ fields merge. */
export type MixerStripPatch = Partial<Omit<MixerStrip, 'eq'>> & { eq?: Partial<Eq4Settings> };

/** `mixer` with `track`'s strip patched, or `mixer` itself when nothing changed. */
export function withStrip(mixer: SongMixer, track: MixTrackKey, patch: MixerStripPatch): SongMixer {
    const current = mixer[track] ?? NEUTRAL_STRIP;
    const next = normalizeStrip(track, {
        ...current,
        ...patch,
        eq: patch.eq ? { ...current.eq, ...patch.eq } : current.eq,
    });
    return stripsEqual(current, next) ? mixer : { ...mixer, [track]: next };
}
