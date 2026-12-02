// The native ("JS") distortion stage (#1663): always available, needs nothing loaded, hands out
// the shared table node on tanh curves computed on first use.

import { describe, expect, it, vi } from 'vitest';
import { NativeDistortion } from '../NativeDistortion';
import { getNativeDistortion } from '../distortionStages';
import { nativeDistortionCurve } from '../backends/nativeDistortion';
import { GPU_DISTORTION_DRIVE_STEPS, GPU_DISTORTION_TABLE_SIZE } from '../backends/gpuDistortion';
import { makeFakeAudioContext } from '../../test/helpers/gpuDistortionFixture';

describe('NativeDistortion', () => {
    it('is always available: no engine, module, GPU or runtime to wait for', async () => {
        const stage = new NativeDistortion();
        const { ctx } = makeFakeAudioContext();
        expect(stage.isReady).toBe(true);
        expect(stage.unavailableReason(ctx)).toBeNull();
        expect(await stage.whenReady()).toBeNull();
        expect(stage.failure).toBeNull();
        // and there is one of it process-wide, from the start
        expect(getNativeDistortion()).toBe(getNativeDistortion());
        expect(getNativeDistortion().unavailableReason(ctx)).toBeNull();
    });

    it('is unavailable only on a context with no WaveShaperNode, and says why', () => {
        const stage = new NativeDistortion();
        const { ctx } = makeFakeAudioContext();
        (ctx as unknown as Record<string, unknown>).createWaveShaper = undefined;
        expect(stage.unavailableReason(ctx)).toMatch(/WaveShaperNode is unavailable/);
        expect(stage.acquire(ctx)).toBeNull();
        expect(stage.failure).toMatch(/WaveShaperNode is unavailable/);
    });

    it('reports a node that throws on creation, and recovers on the next try', () => {
        const stage = new NativeDistortion();
        const { raw, ctx } = makeFakeAudioContext();
        const createWaveShaper = raw.createWaveShaper;
        raw.createWaveShaper = vi.fn(() => {
            throw new Error('boom');
        });
        expect(stage.acquire(ctx)).toBeNull();
        expect(stage.failure).toContain('WaveShaperNode creation failed: boom');
        raw.createWaveShaper = createWaveShaper;
        expect(stage.acquire(ctx)).not.toBeNull();
        expect(stage.failure).toBeNull();
    });

    it('makes a table node whose curve is the tanh curve for the drive, and sets its dry / wet gains', () => {
        const stage = new NativeDistortion();
        const { ctx, nodes } = makeFakeAudioContext();
        const node = stage.acquire(ctx)!;
        node.set(2, { drive: 0.5, mix: 0.25 });
        const shaper = nodes.find((n) => n.name === 'shaper')!;
        expect(Array.from(shaper.curve as Float32Array)).toEqual(Array.from(nativeDistortionCurve(0.5)));
        expect(shaper.oversample).toBe('none');
        const gains = nodes.filter((n) => n.name === 'gain');
        const set = gains.flatMap((n) => (n.gain!.setValueAtTime as ReturnType<typeof vi.fn>).mock.calls);
        expect(set).toEqual(expect.arrayContaining([[0.75, 2], [0.25, 2]]));
    });

    it('computes a curve once per drive step, then serves the same array', () => {
        const stage = new NativeDistortion();
        const first = stage.curveAt(40);
        expect(first).toHaveLength(GPU_DISTORTION_TABLE_SIZE);
        expect(stage.curveAt(40)).toBe(first);
        expect(stage.curveAt(41)).not.toBe(first);
        // a drive picks the nearest step, as the baked banks do
        expect(stage.tableForDrive(0.4)).toBe(first);
        expect(stage.tableForDrive(0.404)).toBe(first);
        expect(Array.from(first)).toEqual(Array.from(nativeDistortionCurve(0.4)));
    });

    it('clamps an out-of-range step to the bank\'s ends, and a non-finite drive to the default step', () => {
        const stage = new NativeDistortion();
        expect(stage.curveAt(-5)).toBe(stage.curveAt(0));
        expect(stage.curveAt(500)).toBe(stage.curveAt(GPU_DISTORTION_DRIVE_STEPS));
        expect(stage.tableForDrive(NaN)).toBe(stage.curveAt(40));
        expect(stage.tableForDrive(9)).toBe(stage.curveAt(GPU_DISTORTION_DRIVE_STEPS));
    });
});
