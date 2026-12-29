/** Envelope followers: the level, live from the strips and offline from their audio. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FollowerSource, SongModulation } from '@/types';
import type { ModPoint } from '../../automation/laneResolver';
import { FOLLOWER_HOP_S, followBuffer, followLevel } from '../envelope';
import { FollowerPlayer } from '../FollowerPlayer';
import { ModulationLayer } from '../ModulationLayer';
import { createModSource } from '../model';

const follower = (over: Partial<FollowerSource> = {}): FollowerSource => ({
    ...createModSource('follower', 'duck') as FollowerSource, gain: 1, attackMs: 5, releaseMs: 50,
    destinations: [{ target: 'synthB', parameter: 'mixGain', depth: -0.5 }], ...over,
});
const RATE = 48000;
/** `level` RMS from `on` to `off` seconds, in a buffer of `seconds`. */
const burst = (level: number, on: number, off: number, seconds: number) =>
    Float32Array.from({ length: seconds * RATE }, (_, i) => (i >= on * RATE && i < off * RATE ? level * (i % 2 ? 1 : -1) : 0));

describe('the envelope', () => {
    it('rises with the attack and falls with the release, whatever the reading rate', () => {
        const rise = (dt: number, reads: number) => {
            let level = 0;
            for (let i = 0; i < reads; i++) level = followLevel(level, 0.8, dt, follower());
            return level;
        };
        expect(rise(0.005, 1)).toBeCloseTo(0.8 * (1 - Math.exp(-1)), 9);
        expect(rise(0.001, 5)).toBeCloseTo(rise(0.005, 1), 9);
        expect(followLevel(0.8, 0, 0.05, follower())).toBeCloseTo(0.8 * Math.exp(-1), 9);
        expect(followLevel(0.5, 10, 100, follower())).toBeCloseTo(1, 9); // never past 1
    });

    it('opens when the strip hits and closes after it', () => {
        const level = followBuffer([burst(0.8, 0.2, 0.3, 1)], RATE, follower());
        expect(level(0.19)).toBe(0);
        expect(level(0.29)).toBeGreaterThan(0.75);
        expect(level(0.35)).toBeLessThan(level(0.31));
        expect(level(0.9)).toBeLessThan(0.001);
        expect(level(99)).toBeLessThan(0.001);
    });
});

describe('live', () => {
    const output = { now: () => clock.now, play: vi.fn<(t: string, p: string, points: readonly ModPoint[], time: number, length: number) => void>() };
    const clock = { now: 0 };
    let rms = 0;
    const release = vi.fn();
    const host = { tap: vi.fn(() => ({ rms: () => rms, release })) };
    let player: FollowerPlayer;
    let layer: ModulationLayer;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        clock.now = 0;
        rms = 0;
        layer = new ModulationLayer({ level: (id) => player.level(id), deferFollowed: true });
        player = new FollowerPlayer(() => layer, output);
    });
    afterEach(() => {
        player.stop();
        vi.useRealTimers();
    });

    const begin = (modulation: SongModulation) => {
        layer.advance(modulation, { pos: 0, step: 0, seconds: 0, length: 10, stepsPerBar: 16, time: 0, noteOn: () => false });
        layer.apply([], () => 0.9);
        player.follow(modulation, host);
    };
    const run = (hops: number) => {
        for (let i = 0; i < hops; i++) {
            clock.now += FOLLOWER_HOP_S;
            vi.advanceTimersByTime(FOLLOWER_HOP_S * 1000);
        }
    };
    const last = () => output.play.mock.calls.at(-1)![2].at(-1)!.value;

    it('ducks what it moves as the strip gets louder, from the knob', () => {
        begin({ seed: 1, sources: [follower()] });
        expect(host.tap).toHaveBeenCalledExactlyOnceWith('kick');
        run(2);
        expect(last()).toBeCloseTo(0.9, 9);
        rms = 0.8;
        run(10);
        expect(last()).toBeCloseTo(0.9 - 0.5 * 0.8, 3);
        rms = 0;
        run(100);
        expect(last()).toBeCloseTo(0.9, 3);
        // At rest nothing more is sent.
        run(200);
        const sent = output.play.mock.calls.length;
        run(20);
        expect(output.play).toHaveBeenCalledTimes(sent);
    });

    it('stays off the step\'s own schedule', () => {
        const modulation = { seed: 1, sources: [follower()] };
        layer.advance(modulation, { pos: 0, step: 0, seconds: 0, length: 0.1, stepsPerBar: 16, time: 0, noteOn: () => false });
        expect(layer.apply([], () => 0.9)).toEqual([]);
        expect(layer.followed().map((route) => route.key)).toEqual(['synthB:mixGain']);
    });

    it('keeps its tap while its settings change, moves it with the track, and lets go on stop', () => {
        begin({ seed: 1, sources: [follower()] });
        player.follow({ seed: 1, sources: [follower({ gain: 2 })] }, host);
        expect(host.tap).toHaveBeenCalledTimes(1);
        player.follow({ seed: 1, sources: [follower({ track: 'snare' })] }, host);
        expect(host.tap).toHaveBeenLastCalledWith('snare');
        expect(release).toHaveBeenCalledTimes(1);
        player.stop();
        expect(release).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('listens to nothing for a follower that moves nothing', () => {
        player.follow({ seed: 1, sources: [follower({ destinations: [] }), follower({ id: 'off', enabled: false })] }, host);
        expect(host.tap).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });
});
