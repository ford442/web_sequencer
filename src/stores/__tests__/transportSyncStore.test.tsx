/**
 * The transport sync store polls every 250 ms. A notification is a React
 * update, and an update restarts a lower-priority render that is under way.
 * A lazy chunk's render has the lowest priority there is and never expires, so
 * a poll that notified every time kept the chassis and the project runtime
 * from mounting on any machine that needed more than 250 ms for that pass.
 */

import { Suspense, lazy, useEffect } from 'react';
import { act, renderHook } from '@testing-library/react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { transportClockController } from '../../midi/clock/TransportClockController';
import { midiPortManager } from '../../midi/MidiPortManager';
import { transportSyncStore, useTransportSyncMode, useTransportSyncStore } from '../transportSyncStore';

function listen(): { listener: ReturnType<typeof vi.fn>; off: () => void } {
    transportSyncStore.refreshTelemetry(); // settle
    const listener = vi.fn();
    return { listener, off: transportSyncStore.subscribe(listener) };
}

describe('transportSyncStore poll', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('notifies nobody while nothing changes', () => {
        const { listener, off } = listen();
        transportSyncStore.refreshTelemetry();
        transportSyncStore.refreshTelemetry();
        off();
        expect(listener).not.toHaveBeenCalled();
    });

    it('notifies once when the telemetry changes', () => {
        const { listener, off } = listen();
        const next = { ...transportClockController.getTelemetry(), measuredBpm: 128 };
        vi.spyOn(transportClockController, 'getTelemetry').mockReturnValue(next);
        transportSyncStore.refreshTelemetry();
        transportSyncStore.refreshTelemetry();
        off();
        expect(listener).toHaveBeenCalledTimes(1);
        expect(transportSyncStore.getState().telemetry.measuredBpm).toBe(128);
    });

    it('notifies when a port appears, is renamed or goes', () => {
        const { listener, off } = listen();
        const inputs = vi.spyOn(midiPortManager, 'getInputs').mockReturnValue([{ id: 'a', name: 'Clock' }]);
        transportSyncStore.refreshTelemetry();
        inputs.mockReturnValue([{ id: 'a', name: 'Clock 2' }]);
        transportSyncStore.refreshTelemetry();
        inputs.mockReturnValue([]);
        transportSyncStore.refreshTelemetry();
        off();
        expect(listener).toHaveBeenCalledTimes(3);
    });

    it('useTransportSyncMode does not re-render for telemetry', () => {
        let renders = 0;
        const { result, unmount } = renderHook(() => {
            renders++;
            return useTransportSyncMode();
        });
        const next = { ...transportClockController.getTelemetry(), measuredBpm: 99 };
        vi.spyOn(transportClockController, 'getTelemetry').mockReturnValue(next);
        act(() => transportSyncStore.refreshTelemetry());
        expect(renders).toBe(1);
        expect(result.current).toBe(transportSyncStore.getState().mode);
        unmount();
    });

    it('lets a lazy chunk mount when its render takes longer than the poll interval', async () => {
        // React's own scheduler, not act()'s queue: the race is between the two.
        const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
        const actEnv = g.IS_REACT_ACT_ENVIRONMENT;
        g.IS_REACT_ACT_ENVIRONMENT = false;

        let mounted = false;
        function Busy(): null {
            const end = performance.now() + 8;
            while (performance.now() < end);
            return null;
        }
        function Slow() {
            useEffect(() => {
                mounted = true;
            }, []);
            // About 480 ms, in units React can yield between.
            return <>{Array.from({ length: 60 }, (_, i) => <Busy key={i} />)}</>;
        }
        const Chunk = lazy(() => Promise.resolve({ default: Slow }));
        function Subscriber(): null {
            useTransportSyncStore();
            return null;
        }

        const root = createRoot(document.createElement('div'));
        try {
            root.render(<><Subscriber /><Suspense fallback={null}><Chunk /></Suspense></>);
            await vi.waitFor(() => expect(mounted).toBe(true), { timeout: 5_000, interval: 50 });
        } finally {
            root.unmount();
            g.IS_REACT_ACT_ENVIRONMENT = actEnv;
        }
    }, 15_000);
});
