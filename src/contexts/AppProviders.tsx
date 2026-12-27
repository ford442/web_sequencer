import type { ReactNode } from 'react';
import { AppStateProvider } from './AppStateContext';
import { CompactLayoutProvider } from './CompactLayoutContext';

/** The app's root providers. Anything added here goes into AppContextBridge too. */
export function AppProviders({ children }: { children: ReactNode }) {
    return (
        <AppStateProvider>
            <CompactLayoutProvider>{children}</CompactLayoutProvider>
        </AppStateProvider>
    );
}
