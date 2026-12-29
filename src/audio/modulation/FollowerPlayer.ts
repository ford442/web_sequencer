/**
 * Envelope followers during live playback. A strip's level is not known ahead,
 * so what a follower moves is not in the step's schedule
 * (`ModulationLayer.followed`): this reads the strips every
 * {@link FOLLOWER_HOP_S} while there is something to move, and glides those
 * parameters to where the new level puts them over the next reading.
 */

import type { AutomationTarget } from '@/types/automation';
import type { FollowerSource, SongModulation } from '@/types/modulation';
import type { MixTrackKey } from '@/types/song';
import type { ModPoint } from '../automation/laneResolver';
import type { StripTap } from '../mixer/MixerHost';
import { FOLLOWER_HOP_S, followLevel, glideLevel } from './envelope';
import { activeDestinations } from './model';
import { controlSpacing, type ModulationLayer } from './ModulationLayer';

/** The strips a follower can listen to (`MixerHost`). */
export interface TapHost {
    tap(track: MixTrackKey): StripTap | null;
}

export interface FollowerOutput {
    /** Context time. */
    now: () => number;
    /** Play `points` of a parameter from context time `time`, `length` seconds long. */
    play: (target: AutomationTarget, parameter: string, points: readonly ModPoint[], time: number, length: number) => void;
}

interface Follower {
    source: FollowerSource;
    tap: StripTap | null;
    previous: number;
    level: number;
}

export class FollowerPlayer {
    private readonly layer: () => ModulationLayer;
    private readonly output: FollowerOutput;
    private modulation: SongModulation | null = null;
    private host: TapHost | null = null;
    private followers = new Map<string, Follower>();
    private timer: ReturnType<typeof setInterval> | undefined;
    private lastReading = 0;
    /** How far between the last two readings {@link level} answers for. */
    private blend = 1;
    private readonly sent = new Map<string, number>();

    constructor(layer: () => ModulationLayer, output: FollowerOutput) {
        this.layer = layer;
        this.output = output;
    }

    /** The level of follower `id`, for the layer. */
    level(id: string): number {
        const follower = this.followers.get(id);
        return follower ? glideLevel(follower.previous, follower.level, this.blend) : 0;
    }

    /** Listen to what `modulation`'s followers follow. Called on every step played. */
    follow(modulation: SongModulation | null, host: TapHost | null): void {
        if (modulation === this.modulation && host === this.host) return;
        this.modulation = modulation;
        const sameHost = host === this.host;
        this.host = host;
        const next = new Map<string, Follower>();
        for (const source of modulation?.sources ?? []) {
            if (source.kind !== 'follower' || activeDestinations(source).length === 0) continue;
            const was = this.followers.get(source.id);
            const keep = sameHost && was?.source.track === source.track;
            next.set(source.id, {
                previous: 0, level: 0, ...was, source, tap: keep ? was.tap : host?.tap(source.track) ?? null,
            });
        }
        for (const [id, was] of this.followers) if (next.get(id)?.tap !== was.tap) was.tap?.release();
        this.followers = next;
        if (next.size === 0) this.stopTimer();
        else if (this.timer === undefined) {
            this.lastReading = this.output.now();
            this.timer = setInterval(() => this.read(), FOLLOWER_HOP_S * 1000);
        }
    }

    /** Transport stop: let go of the strips. */
    stop(): void {
        this.follow(null, null);
    }

    private stopTimer(): void {
        clearInterval(this.timer);
        this.timer = undefined;
        this.sent.clear();
    }

    private read(): void {
        const now = this.output.now();
        const dt = now - this.lastReading;
        if (dt <= 0) return; // a suspended context
        this.lastReading = now;
        for (const follower of this.followers.values()) {
            follower.previous = follower.level;
            follower.level = followLevel(follower.level, follower.tap?.rms() ?? 0, dt, follower.source);
        }
        const layer = this.layer();
        for (const { key, target, parameter } of layer.followed()) {
            const count = Math.max(1, Math.round(FOLLOWER_HOP_S / controlSpacing(parameter)));
            const points: ModPoint[] = [];
            for (let i = 0; i < count; i++) {
                this.blend = (i + 1) / count;
                const value = layer.valueAtTime(target, parameter, now + (i / count) * FOLLOWER_HOP_S);
                if (value === null || value === this.sent.get(key)) continue;
                this.sent.set(key, value);
                points.push({ at: i / count, value });
            }
            this.blend = 1;
            if (points.length > 0) this.output.play(target, parameter, points, now, FOLLOWER_HOP_S);
        }
    }
}
