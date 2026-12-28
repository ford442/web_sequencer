/** The SET panel (#1818) over the real stores on a memory backend. */
import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SavedSongData } from '@/types';

const app = vi.hoisted(() => ({
    getSongData: vi.fn(),
    isInitialized: true,
    pendingRestore: false,
    showToast: vi.fn(),
}));
vi.mock('@/contexts/AppStateContext', () => ({ useAppStateSlice: () => app }));

import { AUTOSAVE_PROJECT_ID, projectStore } from '@/services/ProjectStore';
import SetPanel from '../SetPanel';
import { EMPTY_SET } from '../setModel';
import { setStore } from '../setStore';

function song(tempo: number, bars: number): SavedSongData {
    const lengthSteps = bars * 16;
    return {
        tempo,
        arrangement: { clips: [{ id: 'clip-1', track: 'kick', patternSlot: 0, startStep: 0, lengthSteps, loop: true }], lengthSteps },
    } as unknown as SavedSongData;
}

const rows = () => within(screen.getByRole('list', { name: 'Songs in the set, in order' })).getAllByRole('listitem');
const total = () => screen.getByTestId('set-duration').textContent;
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

async function open() {
    const view = render(<SetPanel onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'ADD OPEN SONG' });
    return view;
}

// The setup's indexedDB is a stub; without one the stores take their memory backend.
beforeAll(() => void vi.stubGlobal('indexedDB', undefined));
afterAll(() => void vi.unstubAllGlobals());

beforeEach(async () => {
    app.isInitialized = true;
    app.showToast.mockClear();
    app.getSongData.mockResolvedValue(song(120, 32));
    for (const { id } of await projectStore.listProjects()) await projectStore.deleteProject(id);
    await setStore.save(EMPTY_SET);
    await projectStore.saveProject('song-one', song(120, 32), { name: 'One' });
    await projectStore.saveProject('song-two', song(120, 16), { name: 'Two' });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('SetPanel', () => {
    it('builds a set, shows its length, and finds it again', async () => {
        const view = await open();
        click('Add One to the set');
        expect(total()).toBe('Total 1:04');
        click('Add Two to the set');
        // 32 + 16 bars of two seconds, 16 of them shared.
        expect(total()).toBe('Total 1:04');

        fireEvent.change(screen.getByRole('combobox', { name: 'Bars of the transition into Two' }), { target: { value: '8' } });
        expect(total()).toBe('Total 1:20');
        fireEvent.change(screen.getByRole('combobox', { name: 'Transition into Two' }), { target: { value: 'cut' } });
        expect(total()).toBe('Total 1:36');

        const lastBar = screen.getByRole('spinbutton', { name: 'Last bar of One' });
        fireEvent.change(lastBar, { target: { value: '24' } });
        expect(total()).toBe('Total 1:36');
        fireEvent.blur(lastBar);
        expect(total()).toBe('Total 1:20');

        click('Move Two up');
        expect(rows().map((row) => /\d\. (Two|One)/.exec(row.textContent)?.[1])).toEqual(['Two', 'One']);

        view.unmount();
        await open();
        expect(rows()).toHaveLength(2);
        expect(rows()[0]).toHaveTextContent('1. Two');
        expect(screen.getByRole('spinbutton', { name: 'Last bar of One' })).toHaveValue(24);
        expect(total()).toBe('Total 1:20');
    });

    it('puts a bar that is out of range back into the song', async () => {
        await open();
        click('Add Two to the set');
        const lastBar = screen.getByRole('spinbutton', { name: 'Last bar of Two' });
        fireEvent.change(lastBar, { target: { value: '99' } });
        fireEvent.keyDown(lastBar, { key: 'Enter' });
        expect(lastBar).toHaveValue(16);
        fireEvent.change(lastBar, { target: { value: '' } });
        fireEvent.blur(lastBar);
        expect(lastBar).toHaveValue(16);
    });

    it('says when a transition does not fit', async () => {
        await open();
        click('Add One to the set');
        click('Add Two to the set');
        fireEvent.change(screen.getByRole('combobox', { name: 'Bars of the transition into Two' }), { target: { value: '32' } });
        expect(screen.getByText('(only 16 fit)')).toBeInTheDocument();
    });

    it('keeps a copy of the open song under a name and never touches the open project', async () => {
        await projectStore.saveProject(AUTOSAVE_PROJECT_ID, song(100, 8));
        const before = await projectStore.loadProject(AUTOSAVE_PROJECT_ID);
        await open();
        // The autosave is whatever song is open, so it is not offered.
        expect(within(screen.getByRole('region', { name: 'Saved songs' })).getAllByRole('listitem')).toHaveLength(2);

        fireEvent.change(screen.getByRole('textbox', { name: 'Name for the open song' }), { target: { value: ' Warm up ' } });
        click('ADD OPEN SONG');
        await waitFor(() => expect(rows()).toHaveLength(1));
        expect(rows()[0]).toHaveTextContent('1. Warm up');

        const kept = (await projectStore.listProjects()).find(({ name }) => name === 'Warm up');
        expect(await projectStore.loadProject(kept!.id)).toEqual(song(120, 32));
        expect(await projectStore.loadProject(AUTOSAVE_PROJECT_ID)).toEqual(before);
    });

    it('does not offer the open song before the app holds one', async () => {
        app.isInitialized = false;
        await open();
        expect(screen.getByRole('button', { name: 'ADD OPEN SONG' })).toBeDisabled();
    });

    it('adds nothing when the song cannot be saved', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(projectStore, 'saveProject').mockResolvedValue({ ok: false, error: 'quota' });
        await open();
        click('ADD OPEN SONG');
        await waitFor(() => expect(app.showToast).toHaveBeenCalledWith('Could not save the song.', 'error'));
        expect(screen.getByText(/No songs yet/)).toBeInTheDocument();
    });

    it('shows a deleted song as missing and keeps the rest of the set', async () => {
        const confirm = vi.fn(() => false);
        vi.stubGlobal('confirm', confirm);
        await open();
        click('Add One to the set');
        click('Add Two to the set');
        click('Delete One');
        expect(screen.queryByText(/Missing/)).toBeNull();

        confirm.mockReturnValue(true);
        click('Delete One');
        await screen.findByText(/Missing/);
        expect(rows()[0]).toHaveTextContent('1. One');
        expect(total()).toBe('Total 0:32');
        expect(await projectStore.hasProject('song-one')).toBe(false);

        click('Remove One from the set');
        expect(rows()).toHaveLength(1);
        expect(screen.queryByText(/Missing/)).toBeNull();
    });
});
