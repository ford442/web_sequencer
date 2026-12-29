import { lazy, Suspense } from 'react'
import { useAppStateSelector } from './contexts/AppStateContext'
import { useUIModalsStore, uiModalsStore } from '@/stores/uiModalsStore'

import TransportHeader from './components/appParts/TransportHeader'
import SequencerNode from './components/appParts/SequencerNode'
import ContextMenuNode from './components/appParts/ContextMenuNode'
import ParamLockBar from './components/appParts/ParamLockBar'
import RackNode from './components/appParts/RackNode'
import { PlainRack } from './components/appParts/PlainRack'
import KeyboardNode from './components/appParts/KeyboardNode'
import { BottomBarNode } from './components/appParts/BottomBarNode'
import { AppEffects } from './components/appParts/AppEffects'
import {
    AISongImportNode, CrashRecoveryNode, LoadingOverlayNode, StartOverlayNode, ToastNode,
} from './components/appParts/AppOverlays'
import { ModalHosts } from './components/appParts/ModalHosts'
import { StageHost } from './components/appParts/StageHost'
import { ArrangementNode, LyricTrackNode, MixNode, MobileTransportNode, ModNode, PianoRollNode, SessionNode, SongModeNode } from './components/appParts/PanelNodes'

import { WhatsNewBanner } from './components/help/WhatsNewBanner'
import { UpdateAvailableToast } from '@/components/UpdateAvailableToast'
import { SEQUENCER_STYLES } from './components/sequencer/constants'
import { MasterLoudnessMeter } from './components/MasterLoudnessMeter'
import { PatchBay } from './components/PatchBay'
import { EngineDegradationBanner } from './components/EngineDegradationBanner'
import { PhoneNotice } from './components/PhoneNotice'
import { RecoveredTakesGate } from './components/RecoveredTakesGate'
import { A11yAnnouncer } from './components/A11yAnnouncer'
import { PanelErrorBoundary } from './components/errors/PanelErrorBoundary'
import { StudioExit } from './components/studio3d/StudioExit'
import { IsolationNotice } from './components/errors/IsolationNotice'
import { useCompactLayoutContext } from './contexts/compactLayoutStore'
import { useSurfaceTexture } from './hooks/useSurfaceTexture'
import { isAgentQuery } from './agent/agentQuery'
import { collabModeFromSearch } from './collab/collabQuery'
import { isChassisLayout } from './components/chassis/chassisModes'

// Route-split: neither renders on first paint — each is behind a query-param
// dev view or the 3D-mode switch — so keep them out of the entry chunk and
// fetch on demand. (The modals are lazy in appParts/ModalHosts.tsx.)
const Studio3D = lazy(() => import('./components/Studio3D').then(module => ({ default: module.Studio3D })));
const VisualStyleShowcase = lazy(() => import('./components/ui/VisualStyleShowcase').then(module => ({ default: module.VisualStyleShowcase })));
// Agent render hook (`window.__HYPHON_AGENT__`): only ?agent=1 / ?e2e=1 load it.
const AgentBridge = lazy(() => import('./agent/AgentBridge'));
// Project doc runtime (#1597 P2), and with ?collab=… the collab session or the
// room panel: a lazy chunk, so Yjs stays out of the entry chunk.
const CollabBridge = lazy(() => import('./collab/CollabBridge'));
// White chassis layout (the default; ?chassis=off opts out): its chunk is only fetched when it is used.
const ChassisNode = lazy(() => import('./components/appParts/ChassisNode').then(module => ({ default: module.ChassisNode })));
const AGENT_MODE = typeof location !== 'undefined' && isAgentQuery(location.search);
const COLLAB_MODE = typeof location !== 'undefined' ? collabModeFromSearch(location.search) : null;
// White hardware chassis (#1580) is the default layout; `?chassis=off` selects the legacy dark rack.
const CHASSIS_MODE = typeof location === 'undefined' || isChassisLayout(location.search);
// Start fetching the chassis chunk now rather than when the first render reaches it.
if (CHASSIS_MODE) void import('./components/appParts/ChassisNode');

/**
 * Layout shell. It reads no app state of its own beyond the background image
 * and the 3D flag: every region below subscribes to exactly the fields it
 * renders (see the `appParts/` components), so a state change re-renders that
 * region and nothing else.
 */
export const App: React.FC = () => {
    const backgroundImage = useAppStateSelector((s) => s.backgroundImage);

    // Sourced directly from the store so this flag alone never forces a
    // re-render on an unrelated app-state update.
    const is3DMode = useUIModalsStore((s) => s.is3DMode);
    const setIs3DMode = uiModalsStore.setIs3DMode;

    const { isCompact, toggleCompact } = useCompactLayoutContext();

    useSurfaceTexture();

    const showVisualReview = typeof location !== 'undefined'
        && new URLSearchParams(location.search).has('visual-review');

    if (showVisualReview) {
        return (
            <Suspense fallback={null}>
                <VisualStyleShowcase />
            </Suspense>
        );
    }

    if (is3DMode) {
        return (
            <>
                <AppEffects />
                <style>{SEQUENCER_STYLES}</style>
                <Suspense fallback={null}><CollabBridge mode={COLLAB_MODE} /></Suspense>
                <div className="relative w-full h-screen bg-black overflow-hidden">
                    <PanelErrorBoundary panel="3d-studio">
                        <Suspense fallback={<div className="flex items-center justify-center h-screen w-screen bg-black text-cyan-400 font-orbitron text-xl tracking-widest animate-pulse">LOADING 3D STUDIO...</div>}>
                            <Studio3D
                                header={<TransportHeader />}
                                sequencer={<SequencerNode />}
                                keyboard={<KeyboardNode />}
                                rack={<RackNode />}
                            />
                        </Suspense>
                    </PanelErrorBoundary>
                    <StudioExit onExit={() => setIs3DMode(false)} />
                </div>
                <StageHost />
            </>
        )
    }

    return (
        <div className={`flex flex-col h-screen w-screen bg-gradient-to-br from-[#050709] via-[#080a0b] to-[#0a0c0f] text-gray-200 overflow-hidden font-sans relative bg-cover bg-center ${isCompact ? 'hyphon-compact' : ''}`} style={{ backgroundImage: backgroundImage ? `url(${backgroundImage})` : undefined }}>
            <AppEffects />
            <a href="#main-content" className="skip-link">Skip to main content</a>
            <A11yAnnouncer />
            <style>{SEQUENCER_STYLES}</style>
            <ToastNode />
            <UpdateAvailableToast />
            <CrashRecoveryNode />
            <RecoveredTakesGate />
            {backgroundImage && <div className="absolute inset-0 bg-black/60 pointer-events-none z-0"></div>}
            <StartOverlayNode />
            <LoadingOverlayNode />

            <AISongImportNode />

            <PanelErrorBoundary panel="modals"><ModalHosts /></PanelErrorBoundary>
            <StageHost />
            {AGENT_MODE && <Suspense fallback={null}><AgentBridge /></Suspense>}
            <Suspense fallback={null}><CollabBridge mode={COLLAB_MODE} /></Suspense>

            <TransportHeader onToggleCompact={toggleCompact} isCompactLayout={isCompact} />

            <PhoneNotice />
            <EngineDegradationBanner />
            <IsolationNotice />

            <PanelErrorBoundary panel="arrangement">
                <SongModeNode />
                <SessionNode />
                <ArrangementNode />
                <PianoRollNode />
            </PanelErrorBoundary>
            <PanelErrorBoundary panel="mix"><MixNode /></PanelErrorBoundary>
            <PanelErrorBoundary panel="mod"><ModNode /></PanelErrorBoundary>

            <MobileTransportNode />

            <LyricTrackNode />

            <main id="main-content" className={`flex-1 relative bg-gradient-to-b from-[#0a0e14] via-[#111827] to-[#050709] shadow-inner flex flex-col justify-start z-10 overflow-y-auto overscroll-y-contain ${isCompact ? 'pb-[calc(var(--hyphon-bottom-bar-h,2.5rem)+4.5rem)]' : 'pb-[calc(var(--hyphon-bottom-bar-h,2.5rem)+0.5rem)]'} hyphon-main-scroll`}>
                <WhatsNewBanner />
                {CHASSIS_MODE ? (
                    <div className="w-full max-w-[1180px] mx-auto shrink-0 pt-4 sm:pt-6 px-2 sm:px-4">
                        <Suspense fallback={null}>
                            <ChassisNode
                                isCompact={isCompact}
                                sequencer={<PanelErrorBoundary panel="sequencer"><SequencerNode /></PanelErrorBoundary>}
                                rack={<PanelErrorBoundary panel="mixer"><RackNode /></PanelErrorBoundary>}
                                keyboard={<KeyboardNode />}
                                master={<MasterLoudnessMeter />}
                            />
                        </Suspense>
                    </div>
                ) : (
                    <div className={`w-full max-w-[1000px] mx-auto shrink-0 pt-4 sm:pt-6 px-2 sm:px-0 ${isCompact ? 'h-[min(55vh,520px)] min-h-[240px]' : 'h-[440px]'}`}>
                        <PanelErrorBoundary panel="sequencer"><SequencerNode /></PanelErrorBoundary>
                    </div>
                )}
                <ContextMenuNode />
                <ParamLockBar />

                {!CHASSIS_MODE && (
                    <div className="w-full max-w-[1000px] mx-auto shrink-0 mt-2 px-2 sm:px-4">
                        <div className={`hyphon-rack-shell hyphon-rack-shell--expandable overflow-hidden ${isCompact ? 'h-[min(40vh,340px)] min-h-[260px]' : 'h-[380px] min-h-[380px]'}`}>
                            <PanelErrorBoundary panel="mixer"><PlainRack><RackNode /></PlainRack></PanelErrorBoundary>
                        </div>
                    </div>
                )}

                {/* Inside the chassis the master strip is its fixed footer and
                    the patch bay opens on the stage with the PCF key (#1586),
                    so neither floats under the instrument there. */}
                {!CHASSIS_MODE && (
                    <>
                        {/* Master true-peak limiter + BS.1770 loudness meters, sitting
                            with the rack because it measures the master bus output. */}
                        <div className="w-full max-w-[1000px] mx-auto shrink-0 mt-2 px-2 sm:px-4">
                            <PanelErrorBoundary panel="master"><MasterLoudnessMeter /></PanelErrorBoundary>
                        </div>

                        {/* Routing editor — collapsed by default so the rack stays the
                            focus; opening it costs nothing until the engine publishes
                            a patch controller. */}
                        <details className="w-full max-w-[1000px] mx-auto shrink-0 mt-2 px-2 sm:px-4">
                            <summary className="cursor-pointer font-mono text-[10px] uppercase tracking-widest text-gray-500 hover:text-cyan-300">
                                Patch Bay
                            </summary>
                            <div className="mt-2">
                                <PatchBay />
                            </div>
                        </details>
                    </>
                )}

                {!CHASSIS_MODE && (
                    <div className="shrink-0 py-3 sm:py-4 mt-2 max-w-[1000px] mx-auto w-full px-2 sm:px-4">
                        <KeyboardNode />
                    </div>
                )}
            </main>

            <BottomBarNode />
        </div>
    )
}

export default App
