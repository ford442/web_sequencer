import { useContext, useMemo } from 'react';
import { AppStateStoreContext } from './appStateStoreContext';
import { CompactLayoutContext } from './compactLayoutStore';
import type { AppState } from './AppStateContext';

/** The app's contexts as values, to hand to `<AppContextBridge>` in another React root. */
export function useAppContexts() {
    const appState = useContext(AppStateStoreContext);
    const compactLayout = useContext(CompactLayoutContext);
    return useMemo(() => ({ appState, compactLayout }), [appState, compactLayout]);
}

export type AppContexts = ReturnType<typeof useAppContexts>;

/** Read the app state when something happens, without subscribing to it. */
export function useAppStateGetter(): () => AppState {
    const store = useContext(AppStateStoreContext);
    if (store === undefined) throw new Error('useAppStateGetter must be used within an AppStateProvider');
    return store.getSnapshot;
}
