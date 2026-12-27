/**
 * The 3D Studio's DOM side: its panels are React roots of their own, and its
 * exit has to outlive anything that crashes. WebGL is replaced here; `<Html>`
 * is replaced by what it does that matters, a separate `createRoot`.
 * tests/studio3d.spec.ts covers the real scene.
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
// App starts fetching these two chunks when it is imported (the chassis) or
// mounted (the project runtime). Importing them here finishes that while the
// file is collected, so no import is still in flight when the environment is
// torn down ("Cannot load … after the environment was torn down", #1811).
import '../collab/CollabBridge';
import '../components/appParts/ChassisNode';
import { AppProviders } from '../contexts/AppProviders';
import { uiModalsStore } from '@/stores/uiModalsStore';

const fail = vi.hoisted(() => ({ keyboard: false }));

vi.mock('../services/AISongStorage', () => ({ AISongStorage: { saveSong: vi.fn(), loadSong: vi.fn() } }));
vi.mock('@react-three/fiber', () => {
    // One object, as the real store: a new `invalidate` per render would be a new effect dependency.
    const state = { invalidate: () => {} };
    return { useThree: (select: (s: object) => unknown) => select(state) };
});
vi.mock('@react-three/drei', () => {
    function Html({ children }: { children: ReactNode }) {
        const host = useRef<HTMLDivElement>(null);
        const root = useRef<Root | null>(null);
        useLayoutEffect(() => {
            const own = createRoot(host.current!);
            root.current = own;
            return () => queueMicrotask(() => own.unmount());
        }, []);
        useLayoutEffect(() => { root.current?.render(children); });
        return <div ref={host} />;
    }
    return {
        Html,
        Float: ({ children }: { children: ReactNode }) => <>{children}</>,
        Stars: () => null,
        ContactShadows: () => null,
        PerformanceMonitor: () => null,
    };
});
vi.mock('../components/studio3d/StudioCanvas', () => ({
    StudioCanvas: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('../components/studio3d/CameraRig', () => ({ CameraRig: () => null }));
vi.mock('../components/studio3d/StudioEnvironment', () => ({ StudioEnvironment: () => null }));
vi.mock('../components/appParts/KeyboardNode', async (importOriginal) => {
    const real = await importOriginal<typeof import('../components/appParts/KeyboardNode')>();
    function KeyboardNode() {
        if (fail.keyboard) throw new Error('forced keyboard crash');
        return <real.KeyboardNode />;
    }
    return { KeyboardNode, default: KeyboardNode };
});

const PANELS = ['header', 'sequencer', 'keyboard', 'rack'];

async function open3D() {
    // Set before the first render: the 2D view has no boundary of its own around the keyboard.
    act(() => uiModalsStore.setIs3DMode(true));
    render(<AppProviders><App /></AppProviders>);
    // The studio is lazy, and each panel's root renders after it.
    await waitFor(() => {
        for (const name of PANELS) expect(screen.getByTestId(`studio-panel-${name}`)).not.toBeEmptyDOMElement();
    }, { timeout: 30_000 });
}

describe('3D Studio', () => {
    beforeEach(() => {
        // The app state polls for gamepads, which happy-dom does not have.
        Object.defineProperty(navigator, 'getGamepads', { value: () => [], configurable: true });
        // The scene's lower-case three.js tags mean nothing to react-dom, which says so loudly.
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
        // Unmount first: left mounted, the app would be back in 2D for the next test.
        cleanup();
        fail.keyboard = false;
        act(() => uiModalsStore.setIs3DMode(false));
        vi.restoreAllMocks();
    });

    it('renders all four panels with the app state', async () => {
        await open3D();
        expect(screen.queryAllByRole('alert')).toHaveLength(0);
        expect(screen.getByRole('button', { name: 'Start Playback' })).toBeInTheDocument();
        expect(screen.getByTestId('step-kick-0')).toBeInTheDocument();
    }, 60_000);

    it('keeps the exit when a panel crashes', async () => {
        fail.keyboard = true;
        await open3D();
        expect(screen.getByTestId('panel-error-3d-keyboard')).toHaveTextContent('forced keyboard crash');
        expect(screen.getByRole('button', { name: 'Start Playback' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Exit 3D View' }));
        expect(uiModalsStore.getSnapshot().is3DMode).toBe(false);
    }, 60_000);

    it('leaves on Escape, unless a dialog is open to take it', async () => {
        await open3D();
        const dialog = document.body.appendChild(document.createElement('div'));
        dialog.setAttribute('aria-modal', 'true');
        fireEvent.keyDown(document.body, { key: 'Escape' });
        expect(uiModalsStore.getSnapshot().is3DMode).toBe(true);

        dialog.remove();
        fireEvent.keyDown(document.body, { key: 'Escape' });
        expect(uiModalsStore.getSnapshot().is3DMode).toBe(false);
    }, 60_000);
});
