import '@testing-library/jest-dom';
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { AppStateProvider } from '../contexts/AppStateContext';
import { CompactLayoutProvider } from '../contexts/CompactLayoutContext';
import { samplerBanksStore } from '../stores/samplerBanksStore';
import { liveProject } from '../collab/liveProject';
// App loads these two through `lazy()`. Importing them here too means the
// transform of their chunks (Yjs, the chassis) is paid while the file is
// collected, so the waits below time the app and not a cold import: on a CI
// runner that import alone outlasted a 30 s wait.
import '../collab/CollabBridge';
import '../components/appParts/ChassisNode';

vi.mock('../services/AISongStorage', () => ({
    AISongStorage: { saveSong: vi.fn(), loadSong: vi.fn() },
}));

// A started engine: a phrase edit prepares the bank's vocal and then
// publishes its alignment, as the real one does.
const engine = vi.hoisted(() => {
    const alignment = { words: [], phonemes: [] };
    const prepareVocal = vi.fn(() => Promise.resolve());
    // The engine hands back the bank's alignment object, not a copy.
    const getAlignment = vi.fn(() => alignment);
    // One engine for the page, as useAudioEngine keeps it.
    const result = {
        audioEngine: {
            setMasterVolume: vi.fn(),
            setGlobalPan: vi.fn(),
            context: { currentTime: 0, sampleRate: 48000 },
            prepareVocal,
            getAlignment,
        },
        isReady: true,
        initializeAudio: vi.fn(),
    };
    return { prepareVocal, result };
});
vi.mock('../hooks/useAudioEngine', () => ({
    useAudioEngine: () => engine.result,
}));
vi.mock('../hooks/usePyodideEngine', () => ({
    usePyodideEngine: () => ({ pyodide: null, isPyodideReady: true, pyodideStatus: 'ready' }),
}));

/**
 * How long the mounted app may take to show the deck. Mounting the whole app in
 * StrictMode on happy-dom is 6-10 s of CPU with this file alone on four cores
 * (development JSX, DOM nodes, GC) and more than 30 s beside the rest of the
 * unit tier, which is what failed on CI (#1811). The app was never stuck: it
 * renders in slices and gets there. The assertions below are what this test
 * checks; this only says how long to wait for the page.
 */
const MOUNT_WAIT_MS = 120_000;

const NESTED_UPDATE = /Maximum update depth|Minified React error #185/;

type ActGlobal = { IS_REACT_ACT_ENVIRONMENT?: boolean };

/** One macrotask: keystrokes reach the page as separate tasks. */
const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Type into `el` the way a browser delivers a keystroke. React takes the
 * priority of updates scheduled during an event from `window.event`, which
 * happy-dom never sets, so it is set for the dispatch.
 */
function typeInto(el: HTMLElement, value: string): void {
    let current: Event | undefined = new Event('input', { bubbles: true });
    const desc = Object.getOwnPropertyDescriptor(window, 'event');
    Object.defineProperty(window, 'event', { configurable: true, get: () => current });
    try {
        fireEvent.change(el, { target: { value } });
    } finally {
        current = undefined;
        if (desc) Object.defineProperty(window, 'event', desc);
        else delete (window as { event?: Event }).event;
    }
}

/**
 * Typing in the Voice/TTS deck phrase box threw React #185 and unmounted the
 * app. Each keystroke updates `ttsPhrases`, which the project runtime writes
 * to the doc and the lyric track mirrors; the mirror's effect left one more
 * render pending after every keystroke, and with keystrokes served first the
 * pending renders added up to React's nested-update limit.
 *
 * happy-dom does not starve React's scheduler task the way the browser does,
 * so this mount does not reproduce the throw on its own; the mechanism is
 * pinned by the LyricTrack, useSamplerBanksState and app-binding tests. This
 * one checks the whole path: the app as main.tsx mounts it, with the project
 * runtime attached, stays up through fast typing and lands the phrase in the
 * store and the doc.
 */
describe('TTS phrase editing with the Voice/TTS deck open', () => {
    // The gamepad poll keeps running while this test types; happy-dom has no
    // Gamepad API.
    const hadGamepads = 'getGamepads' in navigator;
    beforeAll(() => {
        if (!hadGamepads) Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => [] });
    });
    afterAll(() => {
        if (!hadGamepads) delete (navigator as { getGamepads?: unknown }).getGamepads;
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('updates ttsPhrases without hitting the nested-update limit, with the collab runtime running', async () => {
        const errors: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
            errors.push(args.map(String).join(' '));
        });
        const thrown: string[] = [];
        const onError = (e: ErrorEvent) => { thrown.push(String(e.error ?? e.message)); };
        window.addEventListener('error', onError);

        // As main.tsx mounts it.
        render(
            <StrictMode>
                <AppStateProvider>
                    <CompactLayoutProvider>
                        <App />
                    </CompactLayoutProvider>
                </AppStateProvider>
            </StrictMode>,
        );
        await waitFor(() => expect(liveProject.isAttached()).toBe(true), { timeout: MOUNT_WAIT_MS });

        const ttsKey = await screen.findByTestId('chassis-mode-tts', {}, { timeout: MOUNT_WAIT_MS });
        act(() => { fireEvent.click(ttsKey); });
        const box = await screen.findByTestId('chassis-tts-phrase', {}, { timeout: MOUNT_WAIT_MS });

        // Outside act(), as in the browser: one keystroke per task, with React
        // and the engine's prepareVocal settling on their own in between.
        const phrase = 'the quick brown fox jumps over the lazy dog again and again';
        const g = globalThis as ActGlobal;
        const actEnv = g.IS_REACT_ACT_ENVIRONMENT;
        g.IS_REACT_ACT_ENVIRONMENT = false;
        try {
            for (let i = 1; i <= phrase.length; i++) {
                typeInto(box, phrase.slice(0, i));
                await nextTask();
            }
            await nextTask();
        } finally {
            g.IS_REACT_ACT_ENVIRONMENT = actEnv;
            window.removeEventListener('error', onError);
        }

        expect([...errors, ...thrown].filter((e) => NESTED_UPDATE.test(e))).toEqual([]);
        expect(samplerBanksStore.getSnapshot().ttsPhrases[0]).toBe(phrase);
        expect(engine.prepareVocal).toHaveBeenCalled();
        // Still mounted: the deck and its phrase box are on the page.
        expect(screen.getByTestId('chassis-voice-deck')).toBeInTheDocument();
        expect(screen.getByTestId('chassis-tts-phrase')).toHaveValue(phrase);
        // The project doc holds the edit too.
        expect((liveProject.readField('ttsPhrases') as string[])[0]).toBe(phrase);
    }, MOUNT_WAIT_MS + 120_000);
});
