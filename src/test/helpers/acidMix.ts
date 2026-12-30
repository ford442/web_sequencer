import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';

import { repoRoot } from './requireRepoArtifacts';

/** 16-bit mono PCM of the committed 303 baselines. */
function readBaselineWav(path: string): Float32Array {
    const bytes = readFileSync(path);
    let offset = 12;
    while (bytes.toString('ascii', offset, offset + 4) !== 'data') {
        offset += 8 + bytes.readUInt32LE(offset + 4);
    }
    const frames = bytes.readUInt32LE(offset + 4) >> 1;
    return Float32Array.from({ length: frames }, (_, i) => bytes.readInt16LE(offset + 8 + i * 2) / 32768);
}

/** The committed 303 renders layered over a kick: one 44.1 kHz second, normalised to `level`. */
export function acidMix(level: number): Float32Array {
    const dir = join(repoRoot(), 'docs/audio-engine/303-baseline');
    const voices = readdirSync(dir)
        .filter((name) => name.endsWith('.wav'))
        .map((name) => readBaselineWav(join(dir, name)));
    expect(voices.length).toBeGreaterThan(3);
    const mix = Float32Array.from({ length: 44100 }, (_, i) => {
        const beat = i % 11025;
        let sum = Math.sin(beat / 140 + 20 * Math.exp(-beat / 400)) * Math.exp(-beat / 3000);
        voices.forEach((voice, v) => { sum += voice[(i + v * 5000) % voice.length]; });
        return sum;
    });
    const peak = mix.reduce((max, x) => Math.max(max, Math.abs(x)), 0);
    return mix.map((x) => (x / peak) * level);
}
