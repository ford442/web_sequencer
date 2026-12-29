import React, { Suspense, lazy } from 'react'
import { useAppStateSelector, useAppStateSlice } from '../../contexts/AppStateContext'
import { useAppStateGetter } from '../../contexts/useAppContexts'
import { useTransportMixStore } from '../../stores/transportMixStore'
import { usePianoRollStore } from '../../stores/pianoRollStore'
import { mixPanelStore } from '../../stores/mixPanelStore'
import { modPanelStore } from '../../stores/modPanelStore'
import { useValueStore } from '../../stores/valueStore'
import { useCompactLayoutContext } from '../../contexts/compactLayoutStore'
import { SongMode } from '../SongMode'
import { SessionLauncher } from '../SessionLauncher'
import { MobileTransportDock } from '../MobileTransportDock'
import { LyricTrack } from '../LyricTrack'
import { redoHuman, undoHuman, useUndoAvailability } from '../../collab/liveProject'
import { stemInputOf } from '../../utils/stemInput'

const SONG_KEYS = [
    'isSongModeOpen', 'songStructure', 'currentSongMeasure', 'backgroundImage', 'setBackgroundImage',
    'handleSongModeToggle', 'handleSongStructureUpdate', 'handleEditSongStructure',
    'handleAddMeasure', 'handleRemoveMeasure',
    'handleExportXM', 'isSongModeActive', 'setIsSongModeActive',
] as const

export const SongModeNode = React.memo(() => {
    const s = useAppStateSlice(SONG_KEYS)
    // The project's undo (every bound edit, not just the song record).
    const { canUndo: canUndoSong, canRedo: canRedoSong } = useUndoAvailability(s.isSongModeOpen)
    return (
        <SongMode
            isVisible={s.isSongModeOpen}
            songStructure={s.songStructure}
            currentSongStep={s.currentSongMeasure}
            backgroundImage={s.backgroundImage}
            onSetBackgroundImage={s.setBackgroundImage}
            onToggle={s.handleSongModeToggle}
            onUpdateStep={s.handleSongStructureUpdate}
            onEditStructure={s.handleEditSongStructure}
            onUndoSong={undoHuman}
            onRedoSong={redoHuman}
            canUndoSong={canUndoSong}
            canRedoSong={canRedoSong}
            onAddMeasure={s.handleAddMeasure}
            onRemoveMeasure={s.handleRemoveMeasure}
            onExportXM={s.handleExportXM}
            isSongModeActive={s.isSongModeActive}
            onSetIsSongModeActive={s.setIsSongModeActive}
        />
    )
})

const SESSION_KEYS = [
    'isSessionOpen', 'sessionDocument', 'sessionPlayingSlots', 'isSessionCapturing',
    'setIsSessionOpen', 'launchSessionClip', 'launchSessionScene', 'stopSessionTrack',
    'stopSessionAll', 'setSessionQuantization', 'beginSessionCapture', 'finishSessionCapture',
    'loadSessionPack', 'sessionPackFiles', 'setSessionDocument',
    'editArrangement', 'setIsArrangementOpen',
] as const

export const SessionNode = React.memo(() => {
    const s = useAppStateSlice(SESSION_KEYS)
    const { canUndo, canRedo } = useUndoAvailability(s.isSessionOpen)
    // The playhead lives in a ref, so it never triggers a render by itself; it
    // is re-read on each store update, as it was when `App` re-rendered.
    const currentStep = useAppStateSelector((state) => state.currentStepRef.current)
    return (
        <SessionLauncher
            isVisible={s.isSessionOpen}
            document={s.sessionDocument}
            playingSlots={s.sessionPlayingSlots}
            currentStep={currentStep}
            isCapturing={s.isSessionCapturing}
            quantization={s.sessionDocument.quantization}
            onClose={() => s.setIsSessionOpen(false)}
            onLaunchClip={s.launchSessionClip}
            onLaunchScene={s.launchSessionScene}
            onStopTrack={s.stopSessionTrack}
            onStopAll={s.stopSessionAll}
            onSetQuantization={s.setSessionQuantization}
            onBeginCapture={s.beginSessionCapture}
            onFinishCapture={() => {
                // Launches become timeline clips (slot + start + length).
                const captured = s.finishSessionCapture();
                s.editArrangement(() => captured);
                s.setIsArrangementOpen(true);
            }}
            onUndo={undoHuman}
            onRedo={redoHuman}
            canUndo={canUndo}
            canRedo={canRedo}
            onLoadPack={s.loadSessionPack}
            packFiles={s.sessionPackFiles}
            onUpdateDocument={(doc) => s.setSessionDocument(doc)}
        />
    )
})

// Lazy: the timeline's code loads on first open, and nothing of it mounts
// (or re-renders on grid edits) while it is closed.
const ArrangementView = lazy(() => import('../ArrangementView'))

const ARRANGEMENT_KEYS = [
    'isArrangementOpen', 'setIsArrangementOpen', 'arrangement', 'editArrangement',
    'activeTrackSlots', 'isSongModeActive', 'setIsSongModeActive',
] as const

const ArrangementBody = React.memo(() => {
    const s = useAppStateSlice(ARRANGEMENT_KEYS)
    const { canUndo, canRedo } = useUndoAvailability()
    const stepCount = useTransportMixStore((m) => m.stepCount)
    const timeSignature = useTransportMixStore((m) => m.timeSignature)
    const trackLengths = useTransportMixStore((m) => m.trackLengths)
    const meter = React.useMemo(() => ({ stepCount, timeSignature, trackLengths }), [stepCount, timeSignature, trackLengths])
    const getState = useAppStateGetter()
    const getFreezeInput = React.useCallback(() => stemInputOf(getState()), [getState])
    return (
        <Suspense fallback={null}>
            <ArrangementView
                getFreezeInput={getFreezeInput}
                arrangement={s.arrangement}
                meter={meter}
                activeTrackSlots={s.activeTrackSlots}
                isSongModeActive={s.isSongModeActive}
                onSetIsSongModeActive={s.setIsSongModeActive}
                onEdit={s.editArrangement}
                onUndo={undoHuman}
                onRedo={redoHuman}
                canUndo={canUndo}
                canRedo={canRedo}
                onClose={() => s.setIsArrangementOpen(false)}
            />
        </Suspense>
    )
})

export const ArrangementNode = React.memo(() => {
    const isOpen = useAppStateSelector((state) => state.isArrangementOpen)
    return isOpen ? <ArrangementBody /> : null
})

// Lazy: the mixer's code loads on first open; closed, it mounts nothing and no meter runs.
const MixView = lazy(() => import('../mixer/MixView'))

const closeMix = () => mixPanelStore.set(false)

const MixBody = React.memo(() => {
    const { isCompact } = useCompactLayoutContext()
    const analysers = useAppStateSelector((s) => s.audioEngine?.trackAnalysers)
    // The pattern whose lanes the step handler plays (`lanePatternIndex`).
    const patternIndex = useAppStateSelector((s) => (s.isSongModeActive ? s.currentSongMeasure % 8 : 0))
    return (
        <Suspense fallback={null}>
            <MixView analysers={analysers} patternIndex={patternIndex} isCompact={isCompact} onClose={closeMix} />
        </Suspense>
    )
})

export const MixNode = React.memo(() => (useValueStore(mixPanelStore) ? <MixBody /> : null))

// Lazy, like the mixer. The modulators themselves play without it.
const ModPanel = lazy(() => import('../modulation/ModPanel'))

const closeMod = () => modPanelStore.set(false)

const ModBody = React.memo(() => {
    const { isCompact } = useCompactLayoutContext()
    return <Suspense fallback={null}><ModPanel isCompact={isCompact} onClose={closeMod} /></Suspense>
})

export const ModNode = React.memo(() => (useValueStore(modPanelStore) ? <ModBody /> : null))

// Lazy: the piano roll (model, renderers, WGSL) is its own chunk and loads on
// first open from a row header (#1345). Closed, it mounts nothing.
const PianoRollPanel = lazy(() => import('../piano-roll/PianoRollPanel'))

export const PianoRollNode = React.memo(() => {
    const target = usePianoRollStore((state) => state.open)
    return target ? (
        <Suspense fallback={null}>
            <PianoRollPanel target={target} />
        </Suspense>
    ) : null
})

const DOCK_KEYS = [
    'isPlaying', 'isRecording', 'isSongModeOpen', 'isSessionOpen',
    'handlePlayToggle', 'setIsRecording', 'handleTempoHoldStart', 'handleTempoHoldEnd',
    'setIsSongModeOpen', 'setIsSessionOpen', 'handlePanic',
] as const

export const MobileTransportNode = React.memo(() => {
    const s = useAppStateSlice(DOCK_KEYS)
    return (
        <MobileTransportDock
            isPlaying={s.isPlaying}
            isRecording={s.isRecording}
            isSongModeOpen={s.isSongModeOpen}
            isSessionOpen={s.isSessionOpen}
            onPlayToggle={() => void s.handlePlayToggle()}
            onRecordToggle={() => s.setIsRecording(!s.isRecording)}
            onTempoNudgeStart={s.handleTempoHoldStart}
            onTempoNudgeEnd={s.handleTempoHoldEnd}
            onSongModeToggle={() => s.setIsSongModeOpen(!s.isSongModeOpen)}
            onSessionToggle={() => s.setIsSessionOpen(!s.isSessionOpen)}
            onPanic={s.handlePanic}
        />
    )
})

const LYRIC_KEYS = [
    'isLyricTrackVisible', 'ttsPhrases', 'activeSamplerBank', 'isGenerating',
    'handleLyricApply', 'setIsLyricTrackVisible',
] as const

export const LyricTrackNode = React.memo(() => {
    const s = useAppStateSlice(LYRIC_KEYS)
    return (
        <LyricTrack
            isVisible={s.isLyricTrackVisible}
            initialText={s.ttsPhrases[s.activeSamplerBank] || ""}
            isGenerating={s.isGenerating}
            onApply={(...args) => void s.handleLyricApply(...args)}
            onClose={() => s.setIsLyricTrackVisible(false)}
        />
    )
})
