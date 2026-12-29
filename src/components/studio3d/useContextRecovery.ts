/** {@link createContextRecovery} for the life of one visit to the studio. */
import { useEffect, useState } from 'react';
import { engineDegradationStore } from '../../stores/engineDegradationStore';
import { createContextRecovery, STUDIO_CONTEXT_ISSUE_ID, type ContextRecoveryState } from './contextRecovery';

export function useContextRecovery() {
    const [state, setState] = useState<ContextRecoveryState>({ status: 'ok', generation: 0 });
    const [recovery] = useState(() => createContextRecovery(setState));
    useEffect(() => {
        // A new visit tries afresh: what the last one reported is out of date.
        engineDegradationStore.clear(STUDIO_CONTEXT_ISSUE_ID);
        return () => recovery.dispose();
    }, [recovery]);
    return { ...state, recovery };
}
