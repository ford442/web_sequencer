/**
 * Modulators as the last layer of lane resolution (docs/automation.md,
 * "Modulators"). What a parameter plays on a step — its lane, its lock, else
 * the knob — is the *base*; the layer puts `clamp(base + Σ(source × depth), 0, 1)`
 * in its place, as points inside the step. The knob, the lane and the lock are
 * only ever read.
 *
 * `AutomationScheduler` runs one live and `resolveLaneTimeline` one per offline
 * pass (`offline.ts`), so a bounce plays the points the engines were sent.
 */

import type { AutomationTarget, UnifiedAutomationLane } from '@/types/automation';
import type { SongModulation } from '@/types/modulation';
import type { TrackKey } from '@/types/pattern';
import { isOpen303LaneTarget, open303ParamForLane, type ModPoint, type ResolvedLaneValue } from '../automation/laneResolver';
import { isMixLaneParam } from '../mixer/mixParams';
import { modKey, modRoutes, type ModRoute } from './model';
import { NO_RESET, modSourceValue, type ModClock, type ModReset } from './sources';

/** The control rate: one value per 64 frames at 48 kHz, whatever the rate is. */
const MOD_CONTROL_S = 64 / 48000;
/** The strips glide to each value over 10 ms (`ChannelStrip`); closer points would not be heard. */
const STRIP_CONTROL_S = 512 / 48000;
/**
 * A worklet voice holds 256 scheduled records, notes included, and drops what
 * does not fit. The clock runs up to 150 ms ahead, so a voice's modulated
 * parameters share a density that keeps their points under 160 in that window.
 */
const VOICE_RECORDS = 160;
const MAX_LOOKAHEAD_S = 0.15;
/** Steps of history kept for {@link ModulationLayer.valueAtTime}: more than the lookahead spans. */
const KEPT_FRAMES = 32;

/** Seconds between two values of `parameter`, at the least. */
export const controlSpacing = (parameter: string): number => (isMixLaneParam(parameter) ? STRIP_CONTROL_S : MOD_CONTROL_S);

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

export interface ModStep extends ModClock {
    /** Pattern step the transport is on; 0 is where `reset: 'pattern'` starts over. */
    step: number;
    /** Whether `track` has a note on this step (`reset: 'note'`). */
    noteOn: (track: TrackKey) => boolean;
    /** Audio time the step sounds at (live). */
    time?: number;
}

/** What `target.parameter` stands at with no lane and no lock: the knob, as a lane value. Null: not known. */
export type ModBase = (target: AutomationTarget, parameter: string) => number | null;

export interface ModulationLayerOptions {
    /** A follower's level `seconds` into the song (offline) or now (live). */
    level: (sourceId: string, seconds: number) => number;
    /**
     * Live: leave the parameters a follower moves out of the schedule. A level
     * is not known ahead, so `FollowerPlayer` sends those as they sound.
     */
    deferFollowed?: boolean;
}

interface Frame {
    clock: ModStep;
    resets: ReadonlyMap<string, ModReset>;
    /** Base of each modulated parameter on this step, by `modKey`. */
    bases: Map<string, number>;
}

/** The kind of schedule a parameter goes on: parameters of one group share its record budget. */
function recordGroup({ target, parameter }: Pick<ModRoute, 'target' | 'parameter'>): string | null {
    if (isMixLaneParam(parameter)) return null;
    const param = isOpen303LaneTarget(target) ? open303ParamForLane(parameter) : null;
    // Gain nodes of the voice strip, scheduled on the audio graph.
    if (param === 'drive' || param === 'abMix') return null;
    return target;
}

/** The lane a modulated parameter without one plays from (reports name it like any lane). */
function modLane(target: AutomationTarget, parameter: string): UnifiedAutomationLane {
    return {
        id: `mod:${target}:${parameter}`, name: `${target} ${parameter} modulation`, target, parameter,
        source: 'manual', scope: 'song', interpolation: 'step', enabled: true, points: [],
    };
}

export class ModulationLayer {
    private readonly options: ModulationLayerOptions;
    private modulation: SongModulation | null = null;
    private routes: ReadonlyMap<string, ModRoute> = new Map();
    private groupSize: ReadonlyMap<string, number> = new Map();
    private resets = new Map<string, ModReset>();
    private frame: Frame | null = null;
    private readonly frames: Frame[] = [];
    /** Parameters the last step moved: each goes back to its base once when it no longer is. */
    private held: ReadonlyMap<string, ModRoute> = new Map();

    constructor(options: ModulationLayerOptions) {
        this.options = options;
    }

    /** Whether any source moves anything on the current step. */
    get active(): boolean {
        return this.routes.size > 0;
    }

    /** Whether a source moves any parameter of `target`. */
    movesTarget(target: AutomationTarget): boolean {
        for (const route of this.routes.values()) if (route.target === target) return true;
        return false;
    }

    /** Take the step about to be resolved. Call it for every step, in order, ahead of the others. */
    advance(modulation: SongModulation | null | undefined, step: ModStep): void {
        this.use(modulation ?? null);
        if (!this.active) {
            this.frame = null;
            if (this.frames.length > 0) this.frames.length = 0;
            return;
        }
        const previous = this.frame?.clock;
        const contiguous = previous !== undefined && step.pos === previous.pos + 1;
        const resets = new Map(contiguous ? this.resets : []);
        for (const source of this.modulation?.sources ?? []) {
            if (source.kind !== 'lfo' || source.reset === 'free') continue;
            if (source.reset === 'pattern') {
                // Joined partway through a pattern: it began `step.step` steps ago.
                if (step.step === 0 || !resets.has(source.id)) {
                    resets.set(source.id, { pos: step.pos - step.step, seconds: step.seconds - step.step * step.length, salt: 0 });
                }
            } else if (step.noteOn(source.resetTrack)) {
                resets.set(source.id, { pos: step.pos, seconds: step.seconds, salt: step.pos + 1 });
            }
        }
        this.resets = resets;
        this.frame = { clock: step, resets, bases: new Map() };
        if (step.time === undefined) return;
        this.frames.push(this.frame);
        if (this.frames.length > KEPT_FRAMES) this.frames.shift();
    }

    /** Whether a source moves `target.parameter` on the current step. */
    moves(target: AutomationTarget, parameter: string): boolean {
        return this.active && this.routes.has(modKey(target, parameter));
    }

    /** `base` with the modulation at `at` (0–1) of the current step on it: what a note there plays with. */
    value(target: AutomationTarget, parameter: string, base: number, at = 0): number {
        const route = this.routes.get(modKey(target, parameter));
        return route && this.frame ? this.sum(route, this.frame, base, at) : base;
    }

    /**
     * `entries` (what plays on the step, `resolveLaneValuesAtStep`) with every
     * modulated parameter moved, and those without an entry added from their
     * knob. Returns `entries` itself when nothing is modulated.
     */
    apply(entries: ResolvedLaneValue[], baseOf: ModBase): ResolvedLaneValue[] {
        const frame = this.frame;
        if (this.held.size === 0 && (!frame || !this.active)) return entries;
        // Two spellings of one parameter: the later entry is the one that sounds.
        const last = new Map<string, ResolvedLaneValue>();
        for (const entry of entries) last.set(modKey(entry.lane.target, entry.lane.parameter), entry);

        const out = entries.filter(({ lane }) => !this.routes.has(modKey(lane.target, lane.parameter)));
        for (const [key, route] of this.routes) {
            if (!frame) break;
            const entry = last.get(key);
            const base = entry?.value ?? baseOf(route.target, route.parameter);
            if (base === null) continue;
            frame.bases.set(key, base);
            if (this.deferred(route)) continue;
            const points = this.points(route, frame, base);
            out.push({ lane: entry?.lane ?? modLane(route.target, route.parameter), value: points[0].value, points });
        }
        for (const [key, { target, parameter }] of this.held) {
            if (this.routes.has(key) || last.has(key)) continue;
            const value = baseOf(target, parameter);
            if (value !== null) out.push({ lane: modLane(target, parameter), value, released: true });
        }
        this.held = this.routes;
        return out;
    }

    /** Transport stop: the parameters to put back on their base, and forget where the sources were. */
    release(baseOf: ModBase): ResolvedLaneValue[] {
        const held = [...this.held.values()];
        this.held = new Map();
        this.resets.clear();
        this.frame = null;
        this.frames.length = 0;
        return held.flatMap(({ target, parameter }) => {
            const value = baseOf(target, parameter);
            return value === null ? [] : [{ lane: modLane(target, parameter), value, released: true as const }];
        });
    }

    /** The parameters a follower moves: the ones `deferFollowed` keeps off the schedule. */
    followed(): ModRoute[] {
        return [...this.routes.values()].filter((route) => this.deferred(route));
    }

    /** Where a modulated parameter is at audio time `time` (live), or null when it is not moving. */
    valueAtTime(target: AutomationTarget, parameter: string, time: number): number | null {
        const key = modKey(target, parameter);
        const route = this.routes.get(key);
        if (!route) return null;
        for (let i = this.frames.length - 1; i >= 0; i--) {
            const frame = this.frames[i];
            const start = frame.clock.time ?? 0;
            if (start > time) continue;
            const base = frame.bases.get(key);
            return base === undefined ? null : this.sum(route, frame, base, Math.min(1, (time - start) / frame.clock.length));
        }
        return null;
    }

    /** Play `modulation` from here on ({@link advance} does this too). */
    use(modulation: SongModulation | null): void {
        if (modulation === this.modulation) return;
        this.modulation = modulation;
        this.routes = modRoutes(modulation);
        const sizes = new Map<string, number>();
        for (const route of this.routes.values()) {
            const group = recordGroup(route);
            if (group !== null) sizes.set(group, (sizes.get(group) ?? 0) + 1);
        }
        this.groupSize = sizes;
    }

    private deferred(route: ModRoute): boolean {
        return this.options.deferFollowed === true && route.inputs.some(({ source }) => source.kind === 'follower');
    }

    private sum(route: ModRoute, { clock, resets }: Frame, base: number, at: number): number {
        const seed = this.modulation?.seed ?? 0;
        let value = base;
        for (const { source, depth } of route.inputs) {
            const level = source.kind === 'follower' ? this.options.level(source.id, clock.seconds + at * clock.length) : 0;
            value += depth * modSourceValue(source, clock, at, resets.get(source.id) ?? NO_RESET, seed, level);
        }
        return clamp01(value);
    }

    /** The step's values, evenly spaced from its first frame, without the ones that repeat. */
    private points(route: ModRoute, frame: Frame, base: number): ModPoint[] {
        const { length } = frame.clock;
        const count = this.pointCount(route, length);
        const points: ModPoint[] = [];
        for (let i = 0; i < count; i++) {
            const at = i / count;
            const value = this.sum(route, frame, base, at);
            if (i === 0 || value !== points[points.length - 1].value) points.push({ at, value });
        }
        return points;
    }

    private pointCount(route: ModRoute, length: number): number {
        const wanted = Math.max(1, Math.ceil(length / controlSpacing(route.parameter) - 1e-6));
        const group = recordGroup(route);
        if (group === null) return wanted;
        const share = VOICE_RECORDS * length / (MAX_LOOKAHEAD_S + length) / (this.groupSize.get(group) ?? 1);
        return Math.max(1, Math.min(wanted, Math.floor(share)));
    }
}
