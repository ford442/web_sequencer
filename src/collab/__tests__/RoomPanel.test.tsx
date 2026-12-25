import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '@/contexts/AppStateContext';
import { RoomButton } from '@/components/RoomButton';
import { roomPanelStore } from '@/stores/roomPanelStore';
import RoomPanel from '../room/RoomPanel';
import type { RoomApp, RoomController, RoomState } from '../room/roomController';

const appState = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('@/contexts/AppStateContext', () => ({
    useAppStateSlice: (keys: readonly (keyof AppState)[]) => Object.fromEntries(keys.map((key) => [key, appState.current[key]])),
}));

const IDLE: RoomState = {
    phase: 'idle', available: true, role: null, links: null, waitingForSong: false, ownSong: false, canGoBack: false,
    room: null, clientId: null, colors: new Map(), transport: null, name: '', error: null,
};
const OPEN: RoomState = {
    ...IDLE, phase: 'open', role: 'editor', ownSong: true, canGoBack: true, clientId: 1, name: 'Ann',
    links: { editor: 'https://daw.example/#room=e.x', viewer: 'https://daw.example/#room=v.x' },
    room: {
        signalling: 'open', connecting: 0, unreachable: 0, tooLarge: false,
        peers: [{ clientId: 2, role: 'editor', name: 'Bo' }, { clientId: 3, role: 'viewer', name: null }],
        drops: [{ reason: 'oversized', name: 'Mal', at: 5 }],
    },
    colors: new Map([[1, '#111111'], [2, '#222222'], [3, '#333333']]),
    transport: { follow: true, roomPlaying: true },
};

function fakeController(initial: RoomState) {
    let state = initial;
    const listeners = new Set<() => void>();
    let app: RoomApp | undefined;
    const controller = {
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        getSnapshot: () => state,
        openRoom: null,
        start: vi.fn((next: RoomApp) => {
            app = next;
        }),
        appPlaying: vi.fn(), share: vi.fn(() => Promise.resolve()), join: vi.fn(() => Promise.resolve()),
        leave: vi.fn(() => Promise.resolve()), dismiss: vi.fn(), setName: vi.fn(), setFollow: vi.fn(),
    };
    return {
        controller,
        panel: controller as unknown as RoomController,
        app: () => app!,
        set: (next: RoomState) => act(() => {
            state = next;
            listeners.forEach((listener) => listener());
        }),
    };
}

/** The panel, and the header's button for it. */
const show = (controller: RoomController) => <><RoomButton /><RoomPanel controller={controller} /></>;
const button = (name: string | RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
    appState.current = {
        isPlaying: false, isInitialized: false, pendingRestore: false,
        setTransportPlaying: vi.fn(), getSongData: vi.fn(), loadCloudData: vi.fn(), showToast: vi.fn(),
    };
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe('RoomPanel', () => {
    it('says what sharing gives away before it shares', () => {
        const { controller, panel } = fakeController(IDLE);
        const view = render(show(panel));
        expect(screen.queryByRole('region')).toBeNull();
        fireEvent.click(button('SHARE'));
        expect(screen.getByRole('region', { name: 'Room' }).textContent).toMatch(/they can see your IP address/);
        fireEvent.click(button('SHARE THIS SONG'));
        expect(controller.share).toHaveBeenCalledTimes(1);
        fireEvent.keyDown(screen.getByTestId('room-panel'), { key: 'Escape' });
        expect(screen.queryByRole('region')).toBeNull();
        view.unmount();
        // No panel, no button: the header has none without ?collab=webrtc.
        expect(roomPanelStore.getSnapshot()).toBeNull();
    });

    it('opens by itself for a room link, with the notice above JOIN', () => {
        const { controller, panel } = fakeController({ ...IDLE, phase: 'invited', role: 'viewer' });
        render(show(panel));
        const region = screen.getByRole('region', { name: 'Room' });
        expect(region.textContent).toMatch(/watch and listen/);
        const notice = screen.getByText('they can see your IP address');
        expect(notice.compareDocumentPosition(button('JOIN')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        fireEvent.click(button('JOIN'));
        expect(controller.join).toHaveBeenCalledTimes(1);
        fireEvent.click(button('NOT NOW'));
        expect(controller.dismiss).toHaveBeenCalledTimes(1);
    });

    it('lists who is here with name, colour and role, and who was sent away', () => {
        const { controller, panel } = fakeController(OPEN);
        render(show(panel));
        fireEvent.click(button('ROOM · 3'));
        const people = within(screen.getByRole('list', { name: 'People in the room' })).getAllByRole('listitem');
        expect(people.map((li) => li.textContent)).toEqual(['Ann (you)', 'Bo', 'Guestviewing']);
        expect(people.map((li) => (li.firstElementChild as HTMLElement).style.backgroundColor)).toEqual(['#111111', '#222222', '#333333']);
        expect(screen.getByRole('status').textContent).toBe('Mal was disconnected: they sent more at once than is allowed.');
        fireEvent.click(screen.getByRole('checkbox', { name: /Play and stop together/ }));
        expect(controller.setFollow).toHaveBeenCalledWith(false);
        const name = screen.getByRole('textbox', { name: 'YOUR NAME' });
        fireEvent.change(name, { target: { value: 'Cy' } });
        expect(controller.setName).not.toHaveBeenCalled();
        fireEvent.blur(name);
        expect(controller.setName).toHaveBeenCalledWith('Cy');
        fireEvent.click(button('LEAVE, KEEP THIS SONG'));
        fireEvent.click(button('LEAVE, BACK TO BEFORE'));
        expect(controller.leave.mock.calls).toEqual([[true], [false]]);
    });

    it('copies each link, or shows it when the clipboard is closed', async () => {
        const writeText = vi.fn(() => Promise.resolve());
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
        const { panel } = fakeController(OPEN);
        render(show(panel));
        fireEvent.click(button('ROOM · 3'));
        fireEvent.click(button('COPY LINK TO EDIT'));
        expect(await screen.findByRole('button', { name: 'COPIED' })).toBeTruthy();
        expect(writeText).toHaveBeenCalledWith('https://daw.example/#room=e.x');
        writeText.mockRejectedValueOnce(new Error('denied'));
        fireEvent.click(button('COPY LINK TO VIEW'));
        const field = await screen.findByRole<HTMLInputElement>('textbox', { name: /to copy by hand/ });
        expect(field.value).toBe('https://daw.example/#room=v.x');
    });

    it('offers a viewer no editor link', () => {
        const { panel } = fakeController({ ...OPEN, role: 'viewer', links: { editor: null, viewer: 'v' } });
        render(show(panel));
        fireEvent.click(button('ROOM · 3'));
        expect(screen.queryByRole('button', { name: 'COPY LINK TO EDIT' })).toBeNull();
    });

    it('shows an error when one comes, and stays closed once closed', () => {
        const { panel, set } = fakeController(IDLE);
        render(show(panel));
        set({ ...IDLE, error: 'The room did not open: x' });
        expect(screen.getByRole('alert').textContent).toBe('The room did not open: x');
        fireEvent.click(button('Close the room panel'));
        set({ ...IDLE, error: 'The room did not open: x', name: 'Ann' });
        expect(screen.queryByRole('region')).toBeNull();
    });

    it('cannot share from a build without a signalling server', () => {
        const { panel } = fakeController({ ...IDLE, available: false });
        render(show(panel));
        fireEvent.click(button('SHARE'));
        expect(button('SHARE THIS SONG').hasAttribute('disabled')).toBe(true);
        expect(screen.getByRole('region').textContent).toMatch(/no signalling server/);
    });

    it('tells the controller about the app, and saves no song that is not this person’s', async () => {
        const { controller, panel, app } = fakeController(IDLE);
        const view = render(show(panel));
        expect(app().canPlay()).toBe(false);
        await app().saveOwnSong();
        appState.current = { ...appState.current, isInitialized: true, pendingRestore: true, isPlaying: true };
        view.rerender(show(panel));
        expect(app().canPlay()).toBe(true);
        await app().saveOwnSong();
        expect(appState.current.getSongData).not.toHaveBeenCalled();
        expect(controller.appPlaying.mock.calls).toEqual([[false], [true]]);
    });
});
