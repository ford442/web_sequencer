import { createContext } from 'react';
import type { AppStateStore } from '../stores/appStateStore';
import type { AppState } from './AppStateContext';

/**
 * Apart from AppStateContext.tsx, which keeps the provider and the hooks, so
 * that AppContextBridge can be imported without the app's whole state.
 */
export const AppStateStoreContext = createContext<AppStateStore<AppState> | undefined>(undefined);
