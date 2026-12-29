/** The 3D Studio comes back from a lost WebGL context, and gives up rather than going round. */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { engineDegradationStore } from '../../../stores/engineDegradationStore';
import { Studio3D } from '../../Studio3D';
import { createContextRecovery, RESTORE_WAIT_MS, STABLE_MS, STUDIO_CONTEXT_ISSUE_ID } from '../contextRecovery';

const configure = vi.hoisted(() => vi.fn());

vi.mock('@react-three/fiber', () => ({
    extend: () => {},
    useThree: () => () => {},
    createRoot: () => ({ configure, render: () => {}, unmount: () => {} }),
}));
vi.mock('@react-three/drei', () => ({
    ContactShadows: () => null, Float: () => null, PerformanceMonitor: () => null, Stars: () => null,
}));
vi.mock('../CameraRig', () => ({ CameraRig: () => null }));
vi.mock('../Panel', () => ({ Panel: () => null }));
vi.mock('../StudioEnvironment', () => ({ StudioEnvironment: () => null }));

const FALLBACK = 'panel-error-3d-scene';
const canvas = () => document.querySelector('canvas') as HTMLCanvasElement;
const emit = (type: string) => {
    const event = new Event(type, { cancelable: true });
    act(() => { canvas().dispatchEvent(event); });
    return event;
};
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const studio = () => render(<Studio3D header={null} sequencer={null} keyboard={null} rack={null} />);

beforeEach(() => {
    vi.useFakeTimers();
    configure.mockResolvedValue(undefined);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    vi.stubGlobal('ResizeObserver', class {
        report: () => void;
        constructor(report: () => void) { this.report = report; }
        observe() { this.report(); }
        disconnect() {}
    });
});

afterEach(() => {
    cleanup();
    engineDegradationStore.clear(STUDIO_CONTEXT_ISSUE_ID);
    configure.mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('Studio3D after webglcontextlost', () => {
    it('shows the fallback, then starts on a new canvas when restore never fires', async () => {
        studio();
        const first = canvas();
        expect(screen.queryByTestId(FALLBACK)).toBeNull();

        expect(emit('webglcontextlost').defaultPrevented).toBe(true);
        expect(screen.getByTestId(FALLBACK)).toHaveTextContent('lost its graphics context');

        await wait(RESTORE_WAIT_MS);
        expect(screen.queryByTestId(FALLBACK)).toBeNull();
        expect(canvas()).not.toBe(first);
        expect(first.isConnected).toBe(false);
    });

    it('starts again as soon as the context is restored', () => {
        studio();
        const first = canvas();
        emit('webglcontextlost');
        emit('webglcontextrestored');
        expect(screen.queryByTestId(FALLBACK)).toBeNull();
        expect(canvas()).not.toBe(first);
    });

    it('stays on the fallback after two failed restarts, reporting once', async () => {
        const report = vi.spyOn(engineDegradationStore, 'report');
        studio();
        for (let loss = 0; loss < 2; loss++) {
            emit('webglcontextlost');
            await wait(RESTORE_WAIT_MS);
        }
        expect(report).not.toHaveBeenCalled();
        emit('webglcontextlost');
        await wait(STABLE_MS);

        expect(screen.getByTestId(FALLBACK)).toHaveTextContent('after two restarts');
        expect(canvas()).toBeNull();
        expect(report).toHaveBeenCalledTimes(1);
        expect(engineDegradationStore.getIssue(STUDIO_CONTEXT_ISSUE_ID)).toMatchObject({ category: 'gpu', status: 'active' });
    });

    it('counts a restart that cannot make a context, without crashing the panel', async () => {
        studio();
        await wait(0);
        configure.mockRejectedValue(new Error('Error creating WebGL context.'));
        emit('webglcontextlost');
        // One wait per restart: React mounts each new canvas as the wait ends.
        await wait(RESTORE_WAIT_MS);
        await wait(RESTORE_WAIT_MS);

        expect(screen.getByTestId(FALLBACK)).toHaveTextContent('after two restarts');
        expect(screen.queryByText(/crashed/)).toBeNull();
    });
});

describe('createContextRecovery', () => {
    it('forgets earlier failures once a restart has held', async () => {
        const publish = vi.fn();
        const recovery = createContextRecovery(publish);
        for (let loss = 0; loss < 5; loss++) {
            recovery.lost();
            await vi.advanceTimersByTimeAsync(RESTORE_WAIT_MS + STABLE_MS);
        }
        expect(publish).toHaveBeenLastCalledWith({ status: 'ok', generation: 5 });
        recovery.dispose();
    });

    it('waits for a hidden page to be looked at before restarting', async () => {
        const publish = vi.fn();
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        const recovery = createContextRecovery(publish);
        recovery.lost();
        await vi.advanceTimersByTimeAsync(RESTORE_WAIT_MS * 10);
        expect(publish).toHaveBeenLastCalledWith({ status: 'lost', generation: 0 });

        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
        expect(publish).toHaveBeenLastCalledWith({ status: 'ok', generation: 1 });
        recovery.dispose();
    });

    it('leaves a first start that fails to the error boundary', () => {
        const recovery = createContextRecovery(vi.fn());
        expect(recovery.startFailed()).toBe(false);
    });
});
