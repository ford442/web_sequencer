import { useContext, useMemo } from 'react';
import { AppStateStoreContext } from './appStateStoreContext';
import { CompactLayoutContext } from './compactLayoutStore';

/** The app's contexts as values, to hand to `<AppContextBridge>` in another React root. */
export function useAppContexts() {
    const appState = useContext(AppStateStoreContext);
    const compactLayout = useContext(CompactLayoutContext);
    return useMemo(() => ({ appState, compactLayout }), [appState, compactLayout]);
}

export type AppContexts = ReturnType<typeof useAppContexts>;
