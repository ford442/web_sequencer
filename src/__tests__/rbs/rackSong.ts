/** A saved song for the `.rbs` export tests: every ReBirth part has notes, everything else is neutral. */

import { songStructureToArrangement } from '../../arrangement/model';
import {
    DEFAULT_BASS2_PARAMS,
    DEFAULT_CLOSED_HAT_PARAMS,
    DEFAULT_KICK_PARAMS,
    DEFAULT_OPEN_HAT_PARAMS,
    DEFAULT_SNARE_PARAMS,
    DEFAULT_SYNTH_PARAMS_A,
    DEFAULT_SYNTH_PARAMS_B,
} from '../../constants/instrumentDefaults';
import type { TrackKey } from '../../constants/appDefaults';
import type { Note, PartSequence, SavedSongData, SynthParams, UnifiedAutomationLane } from '../../types';

export const RACK_TRACKS = ['partA', 'partB', 'bass2', 'kick', 'snare', 'closedHat', 'openHat'] as const;

const SILENT_TRACKS: readonly TrackKey[] = ['bass2'];

export function sequence(steps: number, hits: readonly number[], note: Partial<Note> = {}): PartSequence {
    return {
        steps: Array.from({ length: steps }, (_, i) => (hits.includes(i) ? { note: 'C2', velocity: 0.75, length: 1, ...note } : null)),
    };
}

const synth = (base: SynthParams): SynthParams => ({ ...base, waveform: '303-saw', delayMix: 0 });

/** `bars` bars of 16 steps, each playing pattern slot 0 of every part. */
export function rackSong(bars = 2, patch: Partial<SavedSongData> = {}): SavedSongData {
    const pattern = Object.fromEntries(
        RACK_TRACKS.map((track) => [track, sequence(16, SILENT_TRACKS.includes(track) ? [] : [0, 4, 8, 12])]),
    ) as Record<(typeof RACK_TRACKS)[number], PartSequence>;
    const trackStorage = Object.fromEntries(RACK_TRACKS.map((track) => [track, [pattern[track]]]));
    const row = Object.fromEntries(RACK_TRACKS.map((track) => [track, 0]));
    const songStructure = Array.from({ length: bars }, () => ({ ...row }));
    return {
        version: 8,
        tempo: 120,
        stepCount: 16,
        swing: 50,
        timeSignature: [4, 4],
        ambianceUrl: '',
        backgroundImage: '',
        pattern: { ...pattern, sampler: [] },
        params: {
            synthA: synth(DEFAULT_SYNTH_PARAMS_A),
            synthB: synth(DEFAULT_SYNTH_PARAMS_B),
            bass2: DEFAULT_BASS2_PARAMS,
            kick: DEFAULT_KICK_PARAMS,
            snare: DEFAULT_SNARE_PARAMS,
            closedHat: DEFAULT_CLOSED_HAT_PARAMS,
            openHat: DEFAULT_OPEN_HAT_PARAMS,
            sampler: [],
        },
        trackStorage: { ...trackStorage, sampler: [] },
        songStructure,
        arrangement: songStructureToArrangement(songStructure, 16),
        ...patch,
    } as unknown as SavedSongData;
}

export function lane(
    target: UnifiedAutomationLane['target'],
    parameter: string,
    points: ReadonlyArray<readonly [step: number, value: number]> = [[0, 0.2], [8, 0.9]],
    extra: Partial<UnifiedAutomationLane> = {},
): UnifiedAutomationLane {
    return {
        id: `${target}-${parameter}`,
        target,
        parameter,
        name: `${target} ${parameter}`,
        points: points.map(([step, value]) => ({ step, value })),
        interpolation: 'step',
        source: 'manual',
        scope: 'song',
        enabled: true,
        ...extra,
    };
}
