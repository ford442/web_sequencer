/** The song's modulators as data: limits, defaults, validation, and which parameters they may move. */

import { TRACK_KEYS } from '@/constants/song';
import { isNoteFxParameter } from '@/sequencer/noteFx/params';
import type { AutomationTarget } from '@/types/automation';
import type {
    FollowerSource, LfoDivision, LfoReset, LfoShape, LfoSource, ModDestination, ModSource, RandomSource, SongModulation,
} from '@/types/modulation';
import type { TrackKey } from '@/types/pattern';
import { isOpen303LaneTarget, laneDispatchGap, open303ParamForLane, ROUTED_AUTOMATION } from '../automation/laneResolver';

export const MAX_MOD_SOURCES = 8;
export const MAX_MOD_DESTINATIONS = 4;
export const LFO_RATE_RANGE = [0.01, 40] as const;
export const FOLLOWER_GAIN_RANGE = [0, 16] as const;
export const FOLLOWER_TIME_RANGE_MS = [1, 2000] as const;
/** Longest drawn shape a song may carry (`DrawableLFO` draws 64 points). */
const MAX_SHAPE_POINTS = 256;

export const LFO_SHAPES: readonly LfoShape[] = ['sine', 'triangle', 'saw', 'square', 'sh', 'custom'];
export const LFO_RESETS: readonly LfoReset[] = ['free', 'pattern', 'note'];

const BAR = /^(\d+) bars?$/;
const NOTE_STEPS: Readonly<Record<string, number>> = {
    '1/32': 0.5, '1/16T': 2 / 3, '1/16': 1, '1/8T': 4 / 3, '1/8': 2, '1/8D': 3,
    '1/4T': 8 / 3, '1/4': 4, '1/4D': 6, '1/2': 8,
};

/** Synced rates, fastest first. */
export const LFO_DIVISIONS: readonly LfoDivision[] = [
    ...Object.keys(NOTE_STEPS) as LfoDivision[], '1 bar', '2 bars', '4 bars', '8 bars',
];

/** 16th steps one period of `division` lasts. */
export function divisionSteps(division: LfoDivision, stepsPerBar: number): number {
    const bars = BAR.exec(division);
    return bars ? Number(bars[1]) * stepsPerBar : NOTE_STEPS[division];
}

/**
 * Whether a modulator can move `target.parameter`: what an automation lane can,
 * but for note FX parameters (they shape which notes there are, not a sound),
 * the 303's slide (a switch the steps own) and WAM plugins, which keep one
 * value per parameter: moving it would change what the song saves.
 */
export function isModulatable(target: AutomationTarget, parameter: string): boolean {
    return target !== 'wam' && laneDispatchGap(target, parameter) === null && !isNoteFxParameter(parameter)
        && !(isOpen303LaneTarget(target) && parameter === 'slide');
}

/** One engine parameter, whatever its lane calls it: `cutoff` and `filterCutoff` of a 303 share a key. */
export function modKey(target: AutomationTarget, parameter: string): string {
    return `${target}:${(isOpen303LaneTarget(target) ? open303ParamForLane(parameter) : null) ?? parameter}`;
}

/** The destinations of `source` that move something. */
export function activeDestinations(source: ModSource): ModDestination[] {
    return source.enabled ? source.destinations.filter((d) => d.depth !== 0 && isModulatable(d.target, d.parameter)) : [];
}

export function hasActiveModulation(modulation: SongModulation | null | undefined): modulation is SongModulation {
    return !!modulation?.sources.some((source) => activeDestinations(source).length > 0);
}

/** Every active destination, by {@link modKey}, with what feeds it. */
export interface ModRoute {
    key: string;
    target: AutomationTarget;
    parameter: string;
    inputs: Array<{ source: ModSource; depth: number }>;
}

export function modRoutes(modulation: SongModulation | null | undefined): Map<string, ModRoute> {
    const routes = new Map<string, ModRoute>();
    for (const source of modulation?.sources ?? []) {
        for (const { target, parameter, depth } of activeDestinations(source)) {
            const key = modKey(target, parameter);
            const route = routes.get(key) ?? { key, target, parameter, inputs: [] };
            route.inputs.push({ source, depth });
            routes.set(key, route);
        }
    }
    return routes;
}

/** How far the inputs of `route` can push it, in lane values either side of its base. */
export function modReach(route: ModRoute): { down: number; up: number } {
    let down = 0;
    let up = 0;
    for (const { source, depth } of route.inputs) {
        // A follower only goes one way: a level is 0…1.
        if (source.kind !== 'follower' || depth < 0) down += Math.abs(depth);
        if (source.kind !== 'follower' || depth > 0) up += Math.abs(depth);
    }
    return { down, up };
}

/** Every parameter a modulator can move, once each, by target. */
export function modulatableParams(): Array<{ target: AutomationTarget; parameters: string[] }> {
    return (Object.keys(ROUTED_AUTOMATION) as AutomationTarget[]).map((target) => {
        const seen = new Map<string, string>();
        for (const parameter of ROUTED_AUTOMATION[target]?.parameters ?? []) {
            const key = modKey(target, parameter);
            if (!seen.has(key) && isModulatable(target, parameter)) seen.set(key, parameter);
        }
        return { target, parameters: [...seen.values()] };
    });
}

// ---- defaults ----

const DEFAULTS = {
    lfo: { shape: 'triangle', sync: true, division: '1 bar', rateHz: 1, phase: 0, reset: 'free', resetTrack: 'partA' },
    follower: { track: 'kick', gain: 4, attackMs: 5, releaseMs: 120 },
    random: { smooth: 0 },
} as const satisfies Record<ModSource['kind'], object>;

export function createModSource(kind: ModSource['kind'], id: string): ModSource {
    return { id, kind, enabled: true, ...DEFAULTS[kind], destinations: [] } as ModSource;
}

// ---- validation ----

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown, [min, max]: readonly [number, number], fallback: number): number =>
    (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback);
const oneOf = <T extends string>(v: unknown, values: readonly T[], fallback: T): T =>
    (values.includes(v as T) ? v as T : fallback);
const isName = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256;

function normalizeDestinations(value: unknown): ModDestination[] {
    const out = new Map<string, ModDestination>();
    for (const raw of Array.isArray(value) ? value as unknown[] : []) {
        if (!isObject(raw) || !isName(raw.target) || !isName(raw.parameter)) continue;
        const target = raw.target as AutomationTarget;
        const key = modKey(target, raw.parameter);
        if (out.has(key) || out.size === MAX_MOD_DESTINATIONS) continue;
        out.set(key, { target, parameter: raw.parameter, depth: num(raw.depth, [-1, 1], 0) });
    }
    return [...out.values()];
}

function normalizeSource(raw: Raw, id: string): ModSource | null {
    const base = { id, enabled: raw.enabled !== false, destinations: normalizeDestinations(raw.destinations) };
    const track = (v: unknown, fallback: TrackKey) => oneOf<TrackKey>(v, TRACK_KEYS, fallback);
    switch (raw.kind) {
        case 'lfo': {
            const d = DEFAULTS.lfo;
            const drawn = Array.isArray(raw.customLfoShape) && raw.customLfoShape.length >= 2
                ? (raw.customLfoShape as unknown[]).slice(0, MAX_SHAPE_POINTS).map((v) => num(v, [0, 1], 0.5))
                : undefined;
            return {
                ...base, kind: 'lfo',
                shape: oneOf(raw.shape, LFO_SHAPES, d.shape),
                sync: raw.sync !== false,
                division: oneOf(raw.division, LFO_DIVISIONS, d.division),
                rateHz: num(raw.rateHz, LFO_RATE_RANGE, d.rateHz),
                phase: num(raw.phase, [0, 1], d.phase),
                reset: oneOf(raw.reset, LFO_RESETS, d.reset),
                resetTrack: track(raw.resetTrack, d.resetTrack),
                ...(drawn ? { customLfoShape: drawn } : {}),
            } satisfies LfoSource;
        }
        case 'follower': {
            const d = DEFAULTS.follower;
            return {
                ...base, kind: 'follower',
                track: track(raw.track, d.track),
                gain: num(raw.gain, FOLLOWER_GAIN_RANGE, d.gain),
                attackMs: num(raw.attackMs, FOLLOWER_TIME_RANGE_MS, d.attackMs),
                releaseMs: num(raw.releaseMs, FOLLOWER_TIME_RANGE_MS, d.releaseMs),
            } satisfies FollowerSource;
        }
        case 'random':
            return { ...base, kind: 'random', smooth: num(raw.smooth, [0, 1], DEFAULTS.random.smooth) } satisfies RandomSource;
        default:
            return null;
    }
}

/** A song's `modulation`, made safe to play. Undefined when it has no modulators. */
export function normalizeModulation(value: unknown): SongModulation | undefined {
    if (!isObject(value) || !Array.isArray(value.sources)) return undefined;
    const sources: ModSource[] = [];
    const ids = new Set<string>();
    for (const raw of value.sources as unknown[]) {
        if (sources.length === MAX_MOD_SOURCES) break;
        if (!isObject(raw)) continue;
        let id = isName(raw.id) ? raw.id : `mod-${sources.length + 1}`;
        while (ids.has(id)) id = `${id}'`;
        const source = normalizeSource(raw, id);
        if (!source) continue;
        ids.add(id);
        sources.push(source);
    }
    return sources.length > 0 ? { seed: num(value.seed, [0, 0xffffffff], 1) >>> 0, sources } : undefined;
}
