/** Media keys and the lock screen, with a mocked `navigator.mediaSession`. */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { songTitleStore } from '../../stores/songTitleStore';
import { createEmptyTrackStorage, defaultActiveTrackSlots, type TrackStorageMap } from '../../utils/trackStorageUtils';
import { useMediaSession, type MediaSessionDeps } from '../useMediaSession';

const handlers = new Map<string, () => void>();
const session = {
    playbackState: 'none' as MediaSessionPlaybackState,
    metadata: null as MediaMetadataInit | null,
    setActionHandler: (action: string, handler: (() => void) | null) => {
        if (handler) handlers.set(action, handler);
        else handlers.delete(action);
    },
};

/** A transport whose button flips `playing`, as the app's does. */
function renderTransport(overrides: Partial<MediaSessionDeps> = {}) {
    const state = { playing: false, songMode: false };
    const togglePlay = vi.fn(() => {
        state.playing = !state.playing;
    });
    const selectSlot = vi.fn();
    const storage: TrackStorageMap = createEmptyTrackStorage();
    const active = defaultActiveTrackSlots();
    const hook = renderHook(() => useMediaSession({
        ...state,
        selectedTrack: 'partA',
        togglePlay,
        selectSlot,
        trackStorageRef: { current: storage },
        activeTrackSlotsRef: { current: active },
        ...overrides,
    }));
    const press = async (action: string) => {
        await act(async () => { handlers.get(action)?.(); await Promise.resolve(); });
        hook.rerender();
    };
    return { hook, state, togglePlay, selectSlot, storage, active, press };
}

let play: MockInstance<() => Promise<void>>;
let pause: MockInstance<() => void>;

beforeEach(() => {
    handlers.clear();
    session.playbackState = 'none';
    session.metadata = null;
    Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: session });
    vi.stubGlobal('MediaMetadata', class { constructor(init: MediaMetadataInit) { Object.assign(this, init); } });
    URL.createObjectURL = vi.fn(() => 'blob:silence');
    play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});

afterEach(() => {
    cleanup();
    songTitleStore.reset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'mediaSession');
});

describe('transport keys', () => {
    it('PLAY and PAUSE press the transport button once each, and nothing when already there', async () => {
        const t = renderTransport();
        await t.press('pause');
        expect(t.togglePlay).not.toHaveBeenCalled();

        await t.press('play');
        expect(t.togglePlay).toHaveBeenCalledTimes(1);
        await t.press('play');
        expect(t.togglePlay).toHaveBeenCalledTimes(1);

        await t.press('pause');
        expect(t.togglePlay).toHaveBeenCalledTimes(2);
        expect(t.state.playing).toBe(false);
    });

    it('STOP stops a running transport', async () => {
        const t = renderTransport();
        await t.press('play');
        await t.press('stop');
        expect(t.togglePlay).toHaveBeenCalledTimes(2);
        expect(t.state.playing).toBe(false);
    });

    it('ignores a second press while the first is still resuming', async () => {
        let done!: () => void;
        const togglePlay = vi.fn(() => new Promise<void>((resolve) => { done = resolve; }));
        const t = renderTransport({ togglePlay });
        await t.press('play');
        await t.press('play');
        expect(togglePlay).toHaveBeenCalledTimes(1);
        await act(() => {
            done();
            return Promise.resolve();
        });
    });
});

describe('what the OS shows', () => {
    it('playbackState and the silent carrier follow the transport', () => {
        const t = renderTransport();
        expect(session.playbackState).toBe('paused');
        expect(play).not.toHaveBeenCalled();

        t.state.playing = true;
        t.hook.rerender();
        expect(session.playbackState).toBe('playing');
        expect(play).toHaveBeenCalledTimes(1);

        pause.mockClear(); // the carrier outlives a test, so mounting may have paused it
        t.state.playing = false;
        t.hook.rerender();
        expect(session.playbackState).toBe('paused');
        expect(pause).toHaveBeenCalledTimes(1);
    });

    it('names the song, under Hyphon', () => {
        renderTransport();
        expect(session.metadata).toMatchObject({ title: 'Untitled song', artist: 'Hyphon' });
        act(() => songTitleStore.set('Acid Rain'));
        expect(session.metadata).toMatchObject({ title: 'Acid Rain', artist: 'Hyphon' });
    });

    it('gives the keys back on unmount', () => {
        const t = renderTransport();
        t.hook.unmount();
        expect(handlers.size).toBe(0);
    });
});

describe('previous / next', () => {
    it('switches the tracks that hold something in the neighbouring slot, both ways', async () => {
        const t = renderTransport();
        for (const slot of [0, 2, 5]) t.storage.kick[slot] = { steps: [] };
        t.storage.partA[0] = { steps: [] };
        t.storage.partA[5] = { steps: [] };
        t.selectSlot.mockImplementation((track: 'partA', slot: number) => { t.active[track] = slot; });

        await t.press('nexttrack');
        expect(t.selectSlot.mock.calls).toEqual([['kick', 2]]);

        // The selected track stayed on 0: the next press still moves on.
        t.selectSlot.mockClear();
        await t.press('nexttrack');
        expect(t.selectSlot.mock.calls).toEqual([['partA', 5], ['kick', 5]]);

        t.selectSlot.mockClear();
        await t.press('previoustrack');
        expect(t.selectSlot.mock.calls).toEqual([['kick', 2]]);
    });

    it('does nothing with one pattern only', async () => {
        const t = renderTransport();
        t.storage.partA[0] = { steps: [] };
        await t.press('nexttrack');
        expect(t.selectSlot).not.toHaveBeenCalled();
    });

    it('is not offered in song mode', () => {
        const t = renderTransport();
        expect(handlers.has('nexttrack')).toBe(true);
        t.state.songMode = true;
        t.hook.rerender();
        expect(handlers.has('nexttrack')).toBe(false);
        expect(handlers.has('previoustrack')).toBe(false);
        expect(handlers.has('play')).toBe(true);
    });
});
