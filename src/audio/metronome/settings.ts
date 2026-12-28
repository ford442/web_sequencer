/**
 * Metronome settings (#1812), kept in this browser: they are about whoever is
 * playing, not about the song, so they are in no song file and no room.
 */
import { createValueStore } from '@/stores/valueStore';

/** `record`: only while something is being recorded. */
export type MetronomeMode = 'off' | 'record' | 'always';

export const METRONOME_MODES: readonly MetronomeMode[] = ['off', 'record', 'always'];
/** Bars counted before a recording begins; 0 = none. */
export const COUNT_IN_BARS = [0, 1, 2, 4] as const;
export type CountInBars = (typeof COUNT_IN_BARS)[number];

export interface MetronomeSettings {
    mode: MetronomeMode;
    countInBars: CountInBars;
    /** Click level, 0 to 1 linear. Not the master's: the click never goes through it. */
    level: number;
}

const DEFAULTS: MetronomeSettings = { mode: 'record', countInBars: 1, level: 0.5 };

export const METRONOME_STORAGE_KEY = 'hyphon.metronome';

export function parseMetronomeSettings(raw: unknown): MetronomeSettings {
    const s = (raw !== null && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof MetronomeSettings, unknown>>;
    return {
        mode: METRONOME_MODES.find((mode) => mode === s.mode) ?? DEFAULTS.mode,
        countInBars: COUNT_IN_BARS.find((bars) => bars === s.countInBars) ?? DEFAULTS.countInBars,
        level: typeof s.level === 'number' && s.level >= 0 && s.level <= 1 ? s.level : DEFAULTS.level,
    };
}

function load(): MetronomeSettings {
    try {
        return parseMetronomeSettings(JSON.parse(localStorage.getItem(METRONOME_STORAGE_KEY) ?? 'null'));
    } catch {
        return DEFAULTS;
    }
}

export const metronomeSettings = createValueStore<MetronomeSettings>(load);

export function updateMetronome(patch: Partial<MetronomeSettings>): void {
    metronomeSettings.set((s) => ({ ...s, ...patch }));
    try {
        localStorage.setItem(METRONOME_STORAGE_KEY, JSON.stringify(metronomeSettings.getSnapshot()));
    } catch {
        /* storage blocked: the setting lasts for this page */
    }
}
