/**
 * The bridge has to carry every context `AppProviders` creates: a provider
 * added to one and not the other leaves the 3D Studio's panels without it.
 */
import { render, waitFor } from '@testing-library/react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeAll, describe, expect, it } from 'vitest';
import { AppContextBridge } from '../contexts/AppContextBridge';
import { useAppContexts, type AppContexts } from '../contexts/useAppContexts';
import { AppProviders } from '../contexts/AppProviders';
import { useAppStateSelector } from '../contexts/AppStateContext';
import { useCompactLayoutContext } from '../contexts/compactLayoutStore';

/** The React fiber tag of a context provider. */
const CONTEXT_PROVIDER_TAG = 10;

interface Fiber { tag: number; type: unknown; return: Fiber | null }

/** Every context provided above `node`, read off React's own tree. */
function contextsAbove(node: Element): Set<unknown> {
    const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
    expect(key, 'React no longer marks DOM nodes with their fiber').toBeDefined();
    const found = new Set<unknown>();
    for (let fiber = (node as unknown as Record<string, Fiber>)[key!] as Fiber | null; fiber; fiber = fiber.return) {
        if (fiber.tag === CONTEXT_PROVIDER_TAG) found.add(fiber.type);
    }
    return found;
}

describe('AppContextBridge', () => {
    // The app state polls for gamepads, which happy-dom does not have.
    beforeAll(() => { Object.defineProperty(navigator, 'getGamepads', { value: () => [], configurable: true }); });

    it('carries every context AppProviders creates into another React root', async () => {
        const captured: AppContexts[] = [];
        function Capture({ report }: { report: (value: AppContexts) => void }) {
            report(useAppContexts());
            return <i data-testid="inside-providers" />;
        }
        const main = render(<AppProviders><Capture report={(value) => captured.push(value)} /></AppProviders>);
        const provided = contextsAbove(main.getByTestId('inside-providers'));
        expect(provided.size).toBeGreaterThan(0);

        function Consumer() {
            const tempo = useAppStateSelector((s) => s.tempo);
            const { isCompact } = useCompactLayoutContext();
            return <i data-testid="bridged">{`${tempo} ${String(isCompact)}`}</i>;
        }
        const host = document.body.appendChild(document.createElement('div'));
        const root = createRoot(host);
        act(() => root.render(<AppContextBridge contexts={captured[captured.length - 1]}><Consumer /></AppContextBridge>));

        const consumer = await waitFor(() => host.querySelector('[data-testid="bridged"]')!);
        expect(consumer.textContent).toMatch(/^\d+ (true|false)$/);
        expect(contextsAbove(consumer)).toEqual(provided);

        act(() => root.unmount());
        host.remove();
    });
});
