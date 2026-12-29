/** What the MOD panel calls things. */

import type { LfoReset, LfoShape, ModSource } from '../../types';

export const SOURCE_KINDS: ReadonlyArray<{ kind: ModSource['kind']; label: string; title: string }> = [
    { kind: 'lfo', label: 'LFO', title: 'An oscillator, free or in time with the song' },
    { kind: 'follower', label: 'FOLLOWER', title: 'Follows how loud a track is' },
    { kind: 'random', label: 'RANDOM', title: 'A new value on every step, the same ones each time the song plays' },
];

export const SHAPE_LABELS: Readonly<Record<LfoShape, string>> = {
    sine: 'Sine', triangle: 'Triangle', saw: 'Saw', square: 'Square', sh: 'Sample & hold', custom: 'Drawn',
};

export const RESET_LABELS: Readonly<Record<LfoReset, string>> = {
    free: 'Never', pattern: 'Pattern start', note: 'Note of',
};

export const sourceName = (source: ModSource, index: number): string =>
    `${index + 1} ${SOURCE_KINDS.find(({ kind }) => kind === source.kind)?.label ?? ''}`;

export const depthText = (depth: number): string => `${depth > 0 ? '+' : ''}${Math.round(depth * 100)}%`;
