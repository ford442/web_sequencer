/**
 * The song's modulators (`SavedSongData.modulation`), null when it has none.
 * Saved, shared and undone as a bound store (`collab/appBindings.ts`), played
 * by `AutomationScheduler`.
 */

import type { AutomationTarget } from '../types/automation';
import type { ModDestination, ModSource, SongModulation } from '../types/modulation';
import { createModSource, MAX_MOD_DESTINATIONS, MAX_MOD_SOURCES, modKey, modRoutes, type ModRoute } from '../audio/modulation/model';
import { createValueStore } from './valueStore';

export const modulationStore = createValueStore<SongModulation | null>(null);

/** Reads where a modulator has a parameter right now (0–1, as a lane value); null while none plays. */
export type LiveModulation = (target: AutomationTarget, parameter: string) => number | null;

/** Set by the scheduler while a playing step is modulated: what the knobs' moving dots read. */
export const liveModulationStore = createValueStore<{ read: LiveModulation } | null>(null);

let routesOf: SongModulation | null = null;
let routes = modRoutes(null);

/** What moves `target.parameter`; the same object until the modulators change. */
export function modRouteFor(target: AutomationTarget, parameter: string): ModRoute | undefined {
    const modulation = modulationStore.getSnapshot();
    if (modulation !== routesOf) {
        routesOf = modulation;
        routes = modRoutes(modulation);
    }
    return routes.get(modKey(target, parameter));
}

const randomId = (): string => `mod-${Math.random().toString(36).slice(2, 10)}`;

/** Add a source; its id, or null when the song has {@link MAX_MOD_SOURCES} already. */
export function addModSource(kind: ModSource['kind']): string | null {
    const current = modulationStore.getSnapshot();
    if (current && current.sources.length >= MAX_MOD_SOURCES) return null;
    const source = createModSource(kind, randomId());
    modulationStore.set({
        seed: current?.seed ?? Math.floor(Math.random() * 0x100000000),
        sources: [...(current?.sources ?? []), source],
    });
    return source.id;
}

/** Drops the whole member with the last source, so the song is saved as one that never had any. */
export function removeModSource(id: string): void {
    modulationStore.set((current) => {
        const sources = current?.sources.filter((source) => source.id !== id) ?? [];
        return current && sources.length > 0 ? { ...current, sources } : null;
    });
}

export function updateModSource(id: string, update: (source: ModSource) => ModSource): void {
    modulationStore.set((current) => {
        if (!current) return current;
        const sources = current.sources.map((source) => (source.id === id ? update(source) : source));
        return sources.some((source, i) => source !== current.sources[i]) ? { ...current, sources } : current;
    });
}

/**
 * Set how far source `id` moves a parameter, adding the destination when it is
 * new. False when the source is gone or has {@link MAX_MOD_DESTINATIONS} others.
 */
export function setModDepth(id: string, { target, parameter, depth }: ModDestination): boolean {
    const source = modulationStore.getSnapshot()?.sources.find((candidate) => candidate.id === id);
    if (!source) return false;
    const key = modKey(target, parameter);
    const at = source.destinations.findIndex((d) => modKey(d.target, d.parameter) === key);
    if (at < 0 && source.destinations.length >= MAX_MOD_DESTINATIONS) return false;
    const next = { target, parameter, depth: Math.min(1, Math.max(-1, depth)) };
    updateModSource(id, (s) => ({
        ...s,
        destinations: at < 0 ? [...s.destinations, next] : s.destinations.map((d, i) => (i === at ? { ...d, depth: next.depth } : d)),
    }));
    return true;
}

export function removeModDestination(id: string, { target, parameter }: Pick<ModDestination, 'target' | 'parameter'>): void {
    const key = modKey(target, parameter);
    updateModSource(id, (s) => ({ ...s, destinations: s.destinations.filter((d) => modKey(d.target, d.parameter) !== key) }));
}
