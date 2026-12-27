/**
 * Carries the app's contexts into another React root (drei's `<Html>` makes one
 * per 3D panel, and it sees none of the tree that created it). Read them with
 * `useAppContexts()` where they exist; hand them on with `<AppContextBridge>`.
 *
 * It mirrors `AppProviders`, which `main.tsx` renders: a provider added there
 * belongs here and in `useAppContexts`, and `AppContextBridge.test.tsx` fails
 * until it is. Import only context objects, not providers: the lazy 3D chunk
 * imports this, and a provider would pull the whole app state with it.
 */
import type { ReactNode } from 'react';
import { AppStateStoreContext } from './appStateStoreContext';
import { CompactLayoutContext } from './compactLayoutStore';
import type { AppContexts } from './useAppContexts';

export function AppContextBridge({ contexts, children }: { contexts: AppContexts; children: ReactNode }) {
    return (
        <AppStateStoreContext.Provider value={contexts.appState}>
            <CompactLayoutContext.Provider value={contexts.compactLayout}>{children}</CompactLayoutContext.Provider>
        </AppStateStoreContext.Provider>
    );
}
