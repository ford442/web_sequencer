/**
 * The `takes` and `comp` fields of an audio clip (#1812, song v8), kept valid:
 * what `model.ts` needs of them on an edit and on load. `takes.ts` has the rest.
 */
import { MEDIA_ID_PATTERN } from '@/constants/song';
import type { AudioClip, AudioTake, CompEntry } from '@/types/song';

/** `clip` with these takes and this comp, and its own source following the first take. */
export function withTakes(clip: AudioClip, takes: AudioTake[], comp: CompEntry[]): AudioClip {
    return { ...clip, mediaId: takes[0].mediaId, offsetFrames: takes[0].offsetFrames, takes, comp };
}

/** Sorted, unique steps, no entry that repeats the one before it. The first entry starts at 0. */
export function tidyComp(comp: readonly CompEntry[]): CompEntry[] {
    const byStep = new Map(comp.map((e) => [e.fromStep, e.take]));
    const out: CompEntry[] = [];
    for (const [fromStep, take] of [...byStep].sort((a, b) => a[0] - b[0])) {
        if (out[out.length - 1]?.take !== take) out.push({ fromStep, take });
    }
    if (out.length) out[0] = { ...out[0], fromStep: 0 };
    return out;
}

/** Every take of the clip moved by `frames` of source, back at most to where the first of them begins. */
export function slipTakes(clip: AudioClip, frames: number): AudioClip {
    if (!clip.takes?.length) return clip;
    const delta = Math.max(Math.round(frames), Math.min(0, -Math.min(...clip.takes.map((t) => t.offsetFrames))));
    return withTakes(clip, clip.takes.map((t) => ({ ...t, offsetFrames: t.offsetFrames + delta })), clip.comp ?? []);
}

// ---- load-time validation ----

const step = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);

/** Persisted takes and comp. Broken ones are dropped; no usable take, no takes at all. */
export function normalizeTakes(
    rawTakes: unknown,
    rawComp: unknown,
): { takes: AudioTake[]; comp: CompEntry[] } | null {
    if (!Array.isArray(rawTakes)) return null;
    const takes: AudioTake[] = [];
    for (const item of rawTakes as unknown[]) {
        const t = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        const atStep = step(t.atStep);
        const offsetFrames = step(t.offsetFrames);
        if (typeof t.id !== 'string' || !t.id || takes.some((other) => other.id === t.id)
            || typeof t.mediaId !== 'string' || !MEDIA_ID_PATTERN.test(t.mediaId) || atStep === null || offsetFrames === null) continue;
        takes.push({
            id: t.id, name: typeof t.name === 'string' ? t.name.slice(0, 256) : '', mediaId: t.mediaId,
            atStep, offsetFrames,
        });
    }
    if (takes.length === 0) return null;
    const comp = (Array.isArray(rawComp) ? rawComp as unknown[] : []).flatMap((item): CompEntry[] => {
        const e = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        const fromStep = step(e.fromStep);
        return fromStep === null || fromStep < 0 || !takes.some((t) => t.id === e.take) ? [] : [{ fromStep, take: e.take as string }];
    });
    return { takes, comp: comp.length ? tidyComp(comp) : [{ fromStep: 0, take: takes[0].id }] };
}
