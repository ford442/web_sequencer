import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startGpuCanvasSession } from '../gpuCanvasSession';
import { resetWebGpuProbe, restartWebGpuDevice } from '../../engines/backends/webgpuProbe';

function makeDevice(label: string) {
    let resolveLost!: (info: GPUDeviceLostInfo) => void;
    const device = {
        label,
        lost: new Promise<GPUDeviceLostInfo>((r) => {
            resolveLost = r;
        }),
        destroy: vi.fn(() => resolveLost({ reason: 'destroyed', message: 'destroyed' } as GPUDeviceLostInfo)),
        lose: () => resolveLost({ reason: 'unknown', message: 'lost' } as unknown as GPUDeviceLostInfo),
    };
    return device;
}

describe('startGpuCanvasSession', () => {
    let context: { configure: ReturnType<typeof vi.fn>; unconfigure: ReturnType<typeof vi.fn> };
    let canvas: HTMLCanvasElement;

    beforeEach(() => {
        resetWebGpuProbe();
        context = { configure: vi.fn(), unconfigure: vi.fn() };
        canvas = document.createElement('canvas');
        canvas.getContext = vi.fn(() => context) as unknown as typeof canvas.getContext;
    });
    afterEach(() => {
        resetWebGpuProbe();
        vi.unstubAllGlobals();
    });

    function stubDevices(devices: ReturnType<typeof makeDevice>[]) {
        let i = 0;
        vi.stubGlobal('navigator', {
            gpu: {
                requestAdapter: vi.fn().mockResolvedValue({
                    requestDevice: vi.fn(() => Promise.resolve(devices[Math.min(i++, devices.length - 1)])),
                }),
                getPreferredCanvasFormat: () => 'bgra8unorm',
            },
        });
    }

    it('rebuilds on the restored device after a loss and never reuses the old session', async () => {
        const first = makeDevice('first');
        const second = makeDevice('second');
        stubDevices([first, second]);
        const disposals: string[] = [];
        const create = vi.fn((device: GPUDevice) => ({ dispose: () => disposals.push(device.label) }));
        const onActive = vi.fn();

        const stop = startGpuCanvasSession(canvas, { create, onActive });
        await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
        expect(create.mock.calls[0]?.[0]).toBe(first);

        first.lose();
        await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
        expect(disposals).toEqual(['first']);
        expect(create.mock.calls[1]?.[0]).toBe(second);
        expect(onActive).toHaveBeenCalledTimes(2);
        // Reconfigured on the new device.
        expect(context.configure).toHaveBeenLastCalledWith(expect.objectContaining({ device: second }));

        stop();
        expect(disposals).toEqual(['first', 'second']);
    });

    it('recovers through a forced restart (the e2e device-loss hook)', async () => {
        const first = makeDevice('first');
        const second = makeDevice('second');
        stubDevices([first, second]);
        const create = vi.fn(() => ({ dispose: vi.fn() }));
        const stop = startGpuCanvasSession(canvas, { create });
        await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));

        await restartWebGpuDevice('test');
        expect(create).toHaveBeenCalledTimes(2);
        stop();
    });

    it('reports unavailable when the probe fails and starts once a device appears', async () => {
        vi.stubGlobal('navigator', { gpu: undefined });
        const create = vi.fn(() => ({ dispose: vi.fn() }));
        const onUnavailable = vi.fn();
        const stop = startGpuCanvasSession(canvas, { create, onUnavailable });
        await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledWith(expect.stringMatching(/navigator\.gpu/)));
        expect(create).not.toHaveBeenCalled();

        stubDevices([makeDevice('late')]);
        await restartWebGpuDevice('power preference changed');
        expect(create).toHaveBeenCalledTimes(1);
        stop();
    });

    it('reports a create() failure as unavailable instead of throwing', async () => {
        stubDevices([makeDevice('first')]);
        const onUnavailable = vi.fn();
        const stop = startGpuCanvasSession(canvas, {
            create: () => {
                throw new Error('pipeline failed');
            },
            onUnavailable,
        });
        await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledWith('pipeline failed'));
        stop();
    });

    describe('with an async create()', () => {
        /** A session per device, each finished by hand. */
        function pendingBuilds() {
            const log: string[] = [];
            const finish: Record<string, () => void> = {};
            const create = vi.fn((device: GPUDevice) => new Promise<{ start(): void; dispose(): void }>((resolve) => {
                finish[device.label] = () => resolve({
                    start: () => log.push(`start ${device.label}`),
                    dispose: () => log.push(`dispose ${device.label}`),
                });
            }));
            return { log, finish, create };
        }

        it('starts the session, then reports it active, once it has compiled', async () => {
            stubDevices([makeDevice('first')]);
            const { log, finish, create } = pendingBuilds();
            const stop = startGpuCanvasSession(canvas, { create, onActive: () => log.push('active') });
            await vi.waitFor(() => expect(create).toHaveBeenCalled());
            expect(log).toEqual([]);
            finish.first();
            await vi.waitFor(() => expect(log).toEqual(['start first', 'active']));
            stop();
            expect(log).toEqual(['start first', 'active', 'dispose first']);
        });

        it('disposes a session that finishes after its device was lost, without starting it', async () => {
            const first = makeDevice('first');
            stubDevices([first, makeDevice('second')]);
            const { log, finish, create } = pendingBuilds();
            const stop = startGpuCanvasSession(canvas, {
                create, onActive: (device) => log.push(`active ${device.label}`), onLost: () => log.push('lost'),
            });
            await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
            first.lose();
            await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
            finish.second();
            await vi.waitFor(() => expect(log).toContain('active second'));
            finish.first();
            await vi.waitFor(() => expect(log).toContain('dispose first'));
            expect(log).toEqual(['lost', 'start second', 'active second', 'dispose first']);
            stop();
        });

        it('disposes a session that finishes after the canvas stopped', async () => {
            stubDevices([makeDevice('first')]);
            const { log, finish, create } = pendingBuilds();
            const onUnavailable = vi.fn();
            const stop = startGpuCanvasSession(canvas, { create, onUnavailable });
            await vi.waitFor(() => expect(create).toHaveBeenCalled());
            stop();
            finish.first();
            await vi.waitFor(() => expect(log).toEqual(['dispose first']));
            expect(onUnavailable).not.toHaveBeenCalled();
        });

        it('reports a rejected compile as unavailable', async () => {
            stubDevices([makeDevice('first')]);
            const onUnavailable = vi.fn();
            const stop = startGpuCanvasSession(canvas, {
                create: () => Promise.reject(new Error('bad shader')),
                onUnavailable,
            });
            await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledWith('bad shader'));
            stop();
        });
    });
});
