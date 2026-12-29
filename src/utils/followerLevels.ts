/**
 * Envelope followers in an offline render: the tracks they follow are rendered
 * first, through their strips, and the levels go into the render proper.
 *
 * That first pass has every other modulator on but no follower, so a follower
 * that ends up moving the level of a track another one follows is not in it.
 */

import { followBuffer, type LevelCurve } from '../audio/modulation/envelope';
import { activeDestinations } from '../audio/modulation/model';
import type { FollowerSource, TrackKey } from '../types';
import { trackMuteSoloStore } from '../stores/trackMuteSoloStore';
import { createSongParts, isSynthPart, modulationOf, type SongParts, type SongPartsOptions } from './songParts';
import { throwIfAborted } from './stemExportBuffers';
import { createStem303Renderer } from './stemExport303';
import type { StemExportInput } from './stemExportTypes';

const channelsOf = (buffer: AudioBuffer): Float32Array[] =>
    Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch));

/** What `track`'s voices play, ahead of its strip; null when that is nothing. */
async function renderTrack(parts: SongParts, input: StemExportInput, track: TrackKey, options: SongPartsOptions): Promise<AudioBuffer | null> {
    const { sequences } = parts.timeline;
    if (track !== 'sampler') {
        if (!sequences[track].steps.some(Boolean)) return null;
        if (!isSynthPart(track)) return parts.renderDrum(track);
        return createStem303Renderer({
            tempo: input.tempo,
            timing: parts.mapSource && parts.timing,
            sampleRate: options.sampleRate,
            signal: options.signal,
            lanes: parts.automationLanes,
            laneTimeline: parts.laneTimeline,
        }).render(parts.synthRequest(track));
    }
    let sum: AudioBuffer | null = null;
    for (let bank = 0; bank < sequences.sampler.length; bank++) {
        if (!sequences.sampler[bank].steps.some(Boolean)) continue;
        const stem = await parts.renderSamplerBank(bank);
        if (stem.kind === 'unsupported') continue; // reported by the render itself
        if (!sum) {
            sum = stem.buffer;
            continue;
        }
        const from = channelsOf(stem.buffer);
        channelsOf(sum).forEach((into, ch) => {
            const add = from[Math.min(ch, from.length - 1)];
            for (let i = 0; i < Math.min(into.length, add.length); i++) into[i] += add[i];
        });
    }
    return sum;
}

/** `createSongParts` with the song's envelope followers in it, which takes a render of what they follow. */
export async function prepareSongParts(input: StemExportInput, options: SongPartsOptions): Promise<SongParts> {
    const parts = createSongParts(input, options);
    const followers = (modulationOf(input)?.sources ?? [])
        .filter((source): source is FollowerSource => source.kind === 'follower' && activeDestinations(source).length > 0);
    if (followers.length === 0) return parts;

    const isAudible = input.isTrackAudible ?? ((track: TrackKey) => trackMuteSoloStore.isAudible(track));
    const strips = new Map<TrackKey, Float32Array[] | null>();
    const levels = new Map<string, LevelCurve>();
    for (const follower of followers) {
        const { track } = follower;
        if (!strips.has(track)) {
            throwIfAborted(options.signal);
            const dry = isAudible(track) ? await renderTrack(parts, input, track, options) : null;
            strips.set(track, dry && channelsOf(await parts.mixer.apply(track, dry)));
        }
        const strip = strips.get(track);
        if (strip) levels.set(follower.id, followBuffer(strip, options.sampleRate, follower));
    }
    return createSongParts({ ...input, followerLevels: levels }, options);
}
