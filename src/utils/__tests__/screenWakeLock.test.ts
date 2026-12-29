/**
 * The screen wake lock: held exactly while someone has a reason for it, taken
 * again after the tab was hidden, never asked for without the API or with the
 * setting off. The four reasons are the transport, STAGE and a take
 * (useKeepScreenAwake) and a render or export (keepAwakeWhile).
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useKeepScreenAwake } from '../../hooks/useKeepScreenAwake';
import { stageStore } from '../../stores/stageStore';
import { patchTimelineRecord, timelineRecordStore } from '../../stores/timelineRecordStore';
import {
    holdScreenAwake, keepAwakeSetting, keepAwakeWhile, KEEP_AWAKE_STORAGE_KEY, setKeepScreenAwake, supportsScreenWakeLock,
} from '../screenWakeLock';

class FakeSentinel extends EventTarget {
    released = false;
    private readonly held: Set<FakeSentinel>;
    constructor(held: Set<FakeSentinel>) {
        super();
        this.held = held;
    }
    release(): Promise<void> {
        if (!this.released) {
            this.released = true;
            this.held.delete(this);
            this.dispatchEvent(new Event('release'));
        }
        return Promise.resolve();
    }
}

const held = new Set<FakeSentinel>();
const request = vi.fn(() => {
    const sentinel = new FakeSentinel(held);
    held.add(sentinel);
    return Promise.resolve(sentinel);
});
let visibility: DocumentVisibilityState = 'visible';

/** Let the request's promise arrive. */
const settle = () => act(async () => { await Promise.resolve(); });

/** As a browser does it: hiding the tab drops the lock, then says so. */
function setVisibility(next: DocumentVisibilityState): void {
    visibility = next;
    if (next === 'hidden') for (const sentinel of [...held]) void sentinel.release();
    document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request } });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
});

afterEach(async () => {
    cleanup();
    await settle();
    expect(held.size, 'a test left the lock held').toBe(0);
    visibility = 'visible';
    request.mockClear();
    setKeepScreenAwake(true);
    stageStore.reset();
    timelineRecordStore.reset();
    Reflect.deleteProperty(navigator, 'wakeLock');
    Reflect.deleteProperty(document, 'visibilityState');
});

describe('the four reasons', () => {
    it('holds the lock while the transport plays', async () => {
        const hook = renderHook(({ playing }) => useKeepScreenAwake(playing), { initialProps: { playing: false } });
        await settle();
        expect(request).not.toHaveBeenCalled();

        hook.rerender({ playing: true });
        await settle();
        expect(request).toHaveBeenCalledExactlyOnceWith('screen');
        expect(held.size).toBe(1);

        hook.rerender({ playing: false });
        await settle();
        expect(held.size).toBe(0);
    });

    it('holds it while STAGE is open, not for the video export panel', async () => {
        renderHook(() => useKeepScreenAwake(false));
        act(() => stageStore.set('export'));
        await settle();
        expect(held.size).toBe(0);

        act(() => stageStore.set('live'));
        await settle();
        expect(held.size).toBe(1);

        act(() => stageStore.set('closed'));
        await settle();
        expect(held.size).toBe(0);
    });

    it('holds it from the count-in to the end of a take, not merely armed', async () => {
        renderHook(() => useKeepScreenAwake(false));
        act(() => patchTimelineRecord({ armed: 'audio-1', phase: 'ready' }));
        await settle();
        expect(held.size).toBe(0);

        for (const phase of ['waiting', 'recording'] as const) {
            act(() => patchTimelineRecord({ phase }));
            await settle();
            expect(held.size, phase).toBe(1);
        }

        act(() => patchTimelineRecord({ phase: 'placing' }));
        await settle();
        expect(held.size).toBe(0);
    });

    it('holds it while a render runs, and lets go when it fails', async () => {
        let fail!: (e: Error) => void;
        const render = keepAwakeWhile(() => new Promise<void>((_, reject) => { fail = reject; }));
        await settle();
        expect(held.size).toBe(1);

        fail(new Error('render failed'));
        await expect(render).rejects.toThrow('render failed');
        expect(held.size).toBe(0);
    });

    it('keeps one lock until the last reason is gone', async () => {
        const first = holdScreenAwake();
        const second = holdScreenAwake();
        await settle();
        first();
        first(); // a second call releases nothing
        await settle();
        expect(held.size).toBe(1);
        expect(request).toHaveBeenCalledTimes(1);
        second();
        expect(held.size).toBe(0);
    });
});

describe('the browser', () => {
    it('takes the lock again after hidden → visible', async () => {
        const release = holdScreenAwake();
        await settle();
        setVisibility('hidden');
        await settle();
        expect(held.size).toBe(0);
        expect(request).toHaveBeenCalledTimes(1);

        setVisibility('visible');
        await settle();
        expect(held.size).toBe(1);
        expect(request).toHaveBeenCalledTimes(2);
        release();
    });

    it('releases a lock that arrives after its reason has gone', async () => {
        holdScreenAwake()();
        await settle();
        expect(request).toHaveBeenCalledTimes(1);
        expect(held.size).toBe(0);
    });

    it('treats a refusal as nothing', async () => {
        request.mockImplementationOnce(() => Promise.reject(new DOMException('battery saver', 'NotAllowedError')));
        const release = holdScreenAwake();
        await settle();
        expect(held.size).toBe(0);
        release();
    });

    it('never asks when the API is missing', async () => {
        Reflect.deleteProperty(navigator, 'wakeLock');
        expect(supportsScreenWakeLock()).toBe(false);
        holdScreenAwake()();
        await settle();
        expect(request).not.toHaveBeenCalled();
    });
});

describe('the setting', () => {
    it('is on by default', () => {
        expect(keepAwakeSetting.getSnapshot()).toBe(true);
    });

    it('never asks while off, and applies at once either way', async () => {
        setKeepScreenAwake(false);
        expect(localStorage.getItem(KEEP_AWAKE_STORAGE_KEY)).toBe('false');
        const release = holdScreenAwake();
        setVisibility('hidden');
        setVisibility('visible');
        await settle();
        expect(request).not.toHaveBeenCalled();

        setKeepScreenAwake(true);
        await settle();
        expect(held.size).toBe(1);
        setKeepScreenAwake(false);
        await settle();
        expect(held.size).toBe(0);
        release();
    });
});
