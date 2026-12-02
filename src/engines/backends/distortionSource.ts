/**
 * Which waveshaper distorts a voice after its filter (#1663).
 *
 * A voice's distortion is chosen independently of its oscillator family and of its
 * filter source: `distortionSource` says whose DSP runs it (`none`; `wam` — the
 * AssemblyScript kernel's soft clip, "WASM OSC" in the UI; `rust` — the Rust
 * kernel's `f32x4` soft clip, "Rust"; or `dwgs` — the DWGS kernel's biased
 * diode-pair saturation, "DWGS"), `distortionDrive` / `distortionMix` are its
 * two knobs. This module is the pure policy half (ids,
 * labels, validation, the one mapping the UI and the offline bounce share);
 * `Voice` owns the graph half.
 */

import type { DistortionSource, SynthParams } from '../../types/synth';

export const DISTORTION_SOURCES: readonly DistortionSource[] = ['none', 'wam', 'rust', 'dwgs'] as const;

/** Sources that run in a worklet stage (everything but `none`). */
export type StagedDistortionSource = Exclude<DistortionSource, 'none'>;

export const DISTORTION_SOURCE_LABELS: Record<DistortionSource, string> = {
    none: 'Off',
    wam: 'WASM OSC',
    rust: 'Rust',
    dwgs: 'DWGS',
};

export const DISTORTION_SOURCE_DESCRIPTIONS: Record<DistortionSource, string> = {
    none: 'No distortion',
    wam: 'The AssemblyScript kernel\'s soft-clip waveshaper, applied after this part\'s oscillator and filter',
    rust: 'The Rust kernel\'s SIMD soft-clip waveshaper, applied after this part\'s oscillator and filter',
    dwgs: 'The DWGS kernel\'s diode-style saturation (asymmetric, so it adds even harmonics), applied after this part\'s oscillator and filter',
};

export const DEFAULT_DISTORTION_SOURCE: DistortionSource = 'none';
export const DEFAULT_DISTORTION_DRIVE = 0.4;
export const DEFAULT_DISTORTION_MIX = 1;

/** Degradation-store id of "this distortion source could not run". */
export function distortionSourceIssueId(source: DistortionSource): string {
    return `distortion-source:${source}`;
}

const warned = new Set<string>();

/** `undefined` is the default (an old song); anything else unknown is reported, not hidden. */
export function resolveDistortionSource(value: unknown): DistortionSource {
    if (value === undefined || value === null) return DEFAULT_DISTORTION_SOURCE;
    if ((DISTORTION_SOURCES as readonly unknown[]).includes(value)) return value as DistortionSource;
    const key = typeof value === 'string' ? value : JSON.stringify(value);
    if (!warned.has(key)) {
        warned.add(key);
        console.warn(`[DistortionSource] unknown distortionSource ${JSON.stringify(value)}; using "${DEFAULT_DISTORTION_SOURCE}"`);
    }
    return DEFAULT_DISTORTION_SOURCE;
}

/** Test seam: forget which unknown values were already reported. */
export function resetDistortionSourceWarningsForTests(): void {
    warned.clear();
}

function unit(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

/** The drive / mix the kernel is given, clamped to 0-1 (a missing or non-finite knob is its default). */
export function distortionKnobs(
    params: Pick<SynthParams, 'distortionDrive' | 'distortionMix'>,
): { drive: number; mix: number } {
    return {
        drive: unit(params.distortionDrive, DEFAULT_DISTORTION_DRIVE),
        mix: unit(params.distortionMix, DEFAULT_DISTORTION_MIX),
    };
}
