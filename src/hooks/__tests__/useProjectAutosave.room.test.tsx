/** Autosave and the crash prompt while a collab room's song is on screen (#1597 P3). */
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrashRecoveryNode } from '@/components/appParts/AppOverlays';
import type { AppState } from '@/contexts/AppStateContext';
import { projectStore } from '@/services/ProjectStore';
import { collabRoomStore } from '@/stores/collabRoomStore';
import type { SavedSongData } from '@/types';
import { useProjectAutosave } from '../useProjectAutosave';

vi.mock('@/contexts/AppStateContext', () => ({
    useAppStateSlice: (keys: readonly (keyof AppState)[]) => Object.fromEntries(keys.map((key) => [key, true])),
}));

const INTERVAL = 8000;

describe('autosave in a room', () => {
    const save = vi.spyOn(projectStore, 'saveProject');
    const ids = () => save.mock.calls.map(([id]) => id);
    let song: Partial<SavedSongData>;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(projectStore, 'migrateLegacyAutosave').mockResolvedValue(false);
        vi.spyOn(projectStore, 'wasCleanShutdown').mockResolvedValue(true);
        vi.spyOn(projectStore, 'backendKind').mockResolvedValue('memory');
        vi.spyOn(projectStore, 'requestPersistence').mockResolvedValue(true);
        save.mockReset().mockResolvedValue({ ok: true });
        song = { tempo: 1 };
    });
    afterEach(() => {
        cleanup();
        collabRoomStore.set(null);
        vi.useRealTimers();
        localStorage.clear();
    });

    const start = (getSongData = () => Promise.resolve(song as SavedSongData)) =>
        renderHook(() => useProjectAutosave({ getSongData, isInitialized: true }));
    const tick = () => act(() => vi.advanceTimersByTimeAsync(INTERVAL));

    it('goes to the room’s project, and never over the own song', async () => {
        start();
        await tick();
        collabRoomStore.set({ projectId: 'room-x', ownSong: false });
        // The same song under another roof is saved again.
        await tick();
        await tick();
        collabRoomStore.set({ projectId: 'room-x', ownSong: false, leaving: true });
        song = { tempo: 2 };
        await tick();
        collabRoomStore.set(null);
        await tick();
        expect(ids()).toEqual(['autosave', 'room-x', 'autosave']);
    });

    it('stays where it is for the one who shared the song', async () => {
        collabRoomStore.set({ projectId: 'room-x', ownSong: true });
        start();
        await tick();
        expect(ids()).toEqual(['autosave']);
    });

    it('drops a song read while the room was changing', async () => {
        start(() => new Promise((resolve) => {
            setTimeout(() => resolve(song as SavedSongData), 100);
        }));
        await tick();
        collabRoomStore.set({ projectId: 'room-x', ownSong: false });
        await act(() => vi.advanceTimersByTimeAsync(200));
        expect(ids()).toEqual([]);
    });
});

describe('the crash prompt', () => {
    afterEach(() => {
        cleanup();
        collabRoomStore.set(null);
    });

    it('waits until the room is left', () => {
        collabRoomStore.set({ projectId: 'room-x', ownSong: false });
        const { container } = render(<CrashRecoveryNode />);
        expect(container.innerHTML).toBe('');
        act(() => collabRoomStore.set(null));
        expect(screen.getAllByRole('button').length).toBeGreaterThan(0);
    });
});
