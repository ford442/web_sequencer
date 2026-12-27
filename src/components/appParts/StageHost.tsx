import React, { lazy, Suspense } from 'react';
import { stageStore } from '@/stores/stageStore';
import { useValueStore } from '@/stores/valueStore';
import { PanelErrorBoundary } from '../errors/PanelErrorBoundary';

const StageRoot = lazy(() => import('@/stage/StageRoot'));

/** STAGE and the video export: nothing of either is fetched before the first open. */
export const StageHost = React.memo(() => {
    const mode = useValueStore(stageStore);
    return mode === 'closed' ? null : (
        <PanelErrorBoundary panel="stage"><Suspense fallback={null}><StageRoot mode={mode} /></Suspense></PanelErrorBoundary>
    );
});
