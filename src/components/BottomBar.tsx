import React, { memo, useCallback, useRef } from 'react'
import { useBottomBarHeightVar } from '../hooks/useHeaderHeightVar'
import type { AiImportStage } from '../hooks/useSongStorage'
import type { ReverbType } from '../types'
import type { AudioEngine } from '../types/engine'
import { registerMidiControlTouch, startMidiLearnForControl } from '../hooks/useMidi'
import { makeMidiControlId } from '../types/midi'
import { MidiBadge } from './MidiBadge'
import { useMidiMapStore } from '../stores/midiMapStore'
import { automationStore, useAutomationStore } from '../stores/automationStore'
import { useSurfaceTexture, type SurfaceTexture } from '../hooks/useSurfaceTexture'
import { helpDiscoveryStore } from '../stores/helpDiscoveryStore'
import { HelpTip } from './help/HelpTip'
import { LoadingButton } from './LoadingButton'
import { historyPanelStore } from '../stores/historyPanelStore'
import { setPanelStore } from '../stores/setPanelStore'
import { stageStore } from '../stores/stageStore';
import { useValueStore } from '../stores/valueStore';
import { keepAwakeSetting, setKeepScreenAwake, supportsScreenWakeLock } from '../utils/screenWakeLock';

interface BottomBarProps {
    viewMode: 'notes' | 'automation'
    setViewMode: React.Dispatch<React.SetStateAction<'notes' | 'automation'>>
    automationParam: string
    setAutomationParam: React.Dispatch<React.SetStateAction<string>>
    isLyricTrackVisible: boolean
    setIsLyricTrackVisible: React.Dispatch<React.SetStateAction<boolean>>
    isImportingAISong: boolean
    aiImportStage: AiImportStage
    aiImportProgress: number
    exportSongToFile: () => void
    exportRbsToFile: () => void
    exportSmfToFile: () => void
    importSongFromFile: () => void
    isExportingRbs: boolean
    isExportingSmf: boolean
    setIsRbsImportModalOpen: React.Dispatch<React.SetStateAction<boolean>>
    setIsSmfImportModalOpen: React.Dispatch<React.SetStateAction<boolean>>
    setIsExportModalOpen: React.Dispatch<React.SetStateAction<boolean>>
    setIsAISongModalOpen: React.Dispatch<React.SetStateAction<boolean>>
    setIsCloudLibraryOpen: React.Dispatch<React.SetStateAction<boolean>>
    handleAutoMix: () => void
    reverbType: ReverbType
    handleReverbType: (e: React.ChangeEvent<HTMLSelectElement>) => void
    masterSaturation: number
    handleMasterSaturation: (e: React.ChangeEvent<HTMLInputElement>) => void
    handleMasterSaturationKeyDown: (e: React.KeyboardEvent) => void
    handleMasterSaturationReset: () => void
    masterVolume: number
    handleMasterVolume: (e: React.ChangeEvent<HTMLInputElement>) => void
    handleMasterVolumeKeyDown: (e: React.KeyboardEvent) => void
    handleMasterVolumeReset: () => void
    globalPan: number
    handleGlobalPan: (e: React.ChangeEvent<HTMLInputElement>) => void
    handleGlobalPanKeyDown: (e: React.KeyboardEvent) => void
    handleGlobalPanReset: () => void
    audioEngine: Pick<AudioEngine, 'triggerTapeStop'> | null | undefined
    forceScriptProcessorFallback: boolean
    setForceScriptProcessorFallback: React.Dispatch<React.SetStateAction<boolean>>
    showToast: (message: string, type?: 'success' | 'error' | 'info') => void
    setShowGamepadDebug: React.Dispatch<React.SetStateAction<boolean>>
    setIsShortcutsHelpOpen: React.Dispatch<React.SetStateAction<boolean>>
    isAutomationRecording?: boolean
    setIsAutomationRecording?: React.Dispatch<React.SetStateAction<boolean>>
    isPlaying?: boolean
}

export const BottomBar = memo(function BottomBar({
    viewMode,
    setViewMode,
    automationParam,
    setAutomationParam,
    isLyricTrackVisible,
    setIsLyricTrackVisible,
    isImportingAISong,
    aiImportStage,
    aiImportProgress,
    exportSongToFile,
    exportRbsToFile,
    exportSmfToFile,
    importSongFromFile,
    isExportingRbs,
    isExportingSmf,
    setIsRbsImportModalOpen,
    setIsSmfImportModalOpen,
    setIsExportModalOpen,
    setIsAISongModalOpen,
    setIsCloudLibraryOpen,
    handleAutoMix,
    reverbType,
    handleReverbType,
    masterSaturation,
    handleMasterSaturation,
    handleMasterSaturationKeyDown,
    handleMasterSaturationReset,
    masterVolume,
    handleMasterVolume,
    handleMasterVolumeKeyDown,
    handleMasterVolumeReset,
    globalPan,
    handleGlobalPan,
    handleGlobalPanKeyDown,
    handleGlobalPanReset,
    audioEngine,
    forceScriptProcessorFallback,
    setForceScriptProcessorFallback,
    showToast,
    setShowGamepadDebug,
    setIsShortcutsHelpOpen,
    isAutomationRecording = false,
    setIsAutomationRecording,
    isPlaying = false,
}: BottomBarProps) {
    const { mappings, activeControls } = useMidiMapStore();
    const { showHardwareAutomation } = useAutomationStore();
    const { texture, cycleTexture } = useSurfaceTexture();
    const keepAwake = useValueStore(keepAwakeSetting);

    const textureLabel: Record<SurfaceTexture, string> = {
        off: 'TX OFF',
        grain: 'GRAIN',
        circuit: 'PCB',
    };

    const masterMidiProps = useCallback((param: 'volume' | 'saturation' | 'pan') => {
        const controlId = makeMidiControlId('master', param);
        return {
            onPointerDown: () => registerMidiControlTouch('master', param),
            onContextMenu: (e: React.MouseEvent) => {
                e.preventDefault();
                startMidiLearnForControl('master', param);
            },
            'data-midi-control': controlId,
        };
    }, []);

    const isMasterMapped = (param: 'volume' | 'saturation' | 'pan') =>
        mappings.some((m) => m.controlId === makeMidiControlId('master', param));
    const isMasterActive = (param: 'volume' | 'saturation' | 'pan') =>
        activeControls[makeMidiControlId('master', param)] !== undefined;

    const handleAudioWorkletToggle = useCallback(() => {
        const newValue = !forceScriptProcessorFallback;
        setForceScriptProcessorFallback(newValue);
        localStorage.setItem('forceScriptProcessorFallback', String(newValue));
        showToast(
            newValue
                ? "ScriptProcessor fallback enabled. Refresh to apply."
                : "AudioWorklet mode enabled. Refresh to apply.",
            'success'
        );
    }, [forceScriptProcessorFallback, setForceScriptProcessorFallback, showToast]);

    const barRef = useRef<HTMLDivElement>(null)
    useBottomBarHeightVar(barRef)

    return (
        <div ref={barRef} className="fixed bottom-0 left-0 right-0 min-h-10 hyphon-toolbar-bottom z-bar flex flex-wrap items-center justify-between gap-y-1 px-4 py-1">
            {/* Left: View Controls */}
            <div className="flex items-center gap-2">
                {/* Notes/Automation Toggle */}
                <div className="flex items-center hyphon-inset-well overflow-hidden" role="group" aria-label="Sequencer view mode">
                    <button type="button"
                        onClick={() => setViewMode('notes')}
                        aria-pressed={viewMode === 'notes'}
                        aria-label="Notes View"
                        title="Notes View"
                        className={`px-2.5 py-1 text-[10px] font-bold transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded ${viewMode === 'notes' ? 'bg-cyan-600 text-white hover:scale-105 active:scale-95' : 'text-gray-500 hover:text-gray-300 hover:scale-105 active:scale-95'}`}
                    >
                        <span aria-hidden="true">NOTES</span>
                    </button>
                    <button type="button"
                        onClick={() => setViewMode('automation')}
                        aria-pressed={viewMode === 'automation'}
                        aria-label="Automation View"
                        title="Automation View"
                        className={`px-2.5 py-1 text-[10px] font-bold transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded ${viewMode === 'automation' ? 'bg-pink-600 text-white hover:scale-105 active:scale-95' : 'text-gray-500 hover:text-gray-300 hover:scale-105 active:scale-95'}`}
                    >
                        <span aria-hidden="true">AUTO</span>
                    </button>
                </div>

                {viewMode === 'automation' && (
                    <>
                        <label className="sr-only" htmlFor="automation-param-select">Automation Parameter</label>
                        <select
                            id="automation-param-select"
                            value={automationParam}
                            onChange={(e) => setAutomationParam(e.target.value)}
                            title="Automation Parameter"
                            className="bg-zinc-950 text-[10px] text-gray-300 border border-zinc-800 px-1.5 py-1 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded"
                        >
                            <option value="formantShift">Formant</option>
                            <option value="vibratoDepth">Vibrato</option>
                            <option value="chordInversion">Chord Inversion</option>
                            <option value="vowel">Vowel (Prophecy)</option>
                            <option value="portamento">Portamento (Prophecy)</option>
                            <option value="macroHarmonics">Harmonics (Macro)</option>
                            <option value="macroTimbre">Timbre (Macro)</option>
                            <option value="macroMorph">Morph (Macro)</option>
                        </select>
                    </>
                )}

                <div className="w-px h-4 bg-gray-700 mx-1" />

                {/* Live Automation Record Toggle (for creating RBS songs with movement) */}
                {setIsAutomationRecording && (
                    <HelpTip topicId="automation-rec-auto" showOnFirstUse position="top">
                    <button type="button"
                        onClick={() => {
                            if (!isPlaying) return;
                            setIsAutomationRecording(!isAutomationRecording);
                        }}
                        aria-disabled={!isPlaying}
                        aria-pressed={isAutomationRecording}
                        aria-label={
                            !isPlaying
                                ? 'Start playback to record automation'
                                : isAutomationRecording
                                    ? 'Stop automation recording'
                                    : 'Record automation'
                        }
                        title={
                            !isPlaying
                                ? 'Start playback to record automation'
                                : isAutomationRecording
                                    ? 'Stop Automation Recording (saves to song lanes)'
                                    : 'Record Automation (arm+ capture knob moves while playing)'
                        }
                        className={`h-6 px-2 rounded-md font-orbitron text-[9px] font-bold tracking-wider transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] ${!isPlaying ? 'opacity-50 cursor-not-allowed' : 'hover:scale-105 active:scale-95'} ${isAutomationRecording ? 'bg-red-600 text-white animate-pulse shadow-[0_0_10px_rgba(239,68,68,0.6)]' : `bg-zinc-800 text-red-400 border border-red-900/50 ${!isPlaying ? '' : 'hover:bg-red-950 hover:text-red-300'}`}`}
                    >
                        {isAutomationRecording ? <><span aria-hidden="true">●</span> <span aria-hidden="true">REC</span></> : <span aria-hidden="true">REC AUTO</span>}
                    </button>
                    </HelpTip>
                )}

                <button
                    type="button"
                    onClick={() => automationStore.toggleShowHardwareAutomation()}
                    aria-pressed={showHardwareAutomation}
                    aria-label="Toggle automation curve overlay on hardware knobs"
                    title="Show automation curves on knobs (dims non-automated params)"
                    className={`h-6 px-2 rounded-md font-orbitron text-[9px] font-bold tracking-wider border transition-all duration-150 ${
                        showHardwareAutomation
                            ? 'bg-cyan-700 text-white border-cyan-400'
                            : 'bg-zinc-800 text-cyan-400 border-cyan-900/50'
                    }`}
                >
                    <span aria-hidden="true">AUTO VIEW</span>
                </button>

                {/* LYRICS Button */}
                <button type="button"
                    onClick={() => setIsLyricTrackVisible(!isLyricTrackVisible)}
                    aria-pressed={isLyricTrackVisible}
                    aria-label="Toggle Global Lyric Track"
                    title="Toggle Global Lyric Track"
                    className={`h-6 px-2.5 rounded-md font-orbitron text-[10px] font-bold tracking-wide transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] hover:scale-105 active:scale-95 ${isLyricTrackVisible ? 'bg-cyan-600 text-white shadow-[0_0_8px_rgba(6,182,212,0.5)]' : 'bg-zinc-800 text-cyan-400 border border-zinc-700 hover:bg-zinc-700'}`}
                >
                    <span aria-hidden="true">LYRICS</span>
                </button>
            </div>

            {/* Center: File Operations */}
            <div className="flex items-center gap-1.5">
                <button type="button"
                    onClick={() => { if (isImportingAISong) return; exportSongToFile(); }}
                    aria-disabled={isImportingAISong}
                    aria-label="Save project to JSON"
                    className={`h-6 px-2 text-[10px] font-bold text-green-400 bg-zinc-900 border border-green-900/50 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded ${isImportingAISong ? 'opacity-50 cursor-not-allowed' : 'hover:bg-green-950/30 hover:scale-105 active:scale-95'}`}
                    title={isImportingAISong ? "Cannot save while importing AI song" : "Save to JSON"}
                >
                    <span aria-hidden="true">💾 SAVE</span>
                </button>
                <button type="button"
                    onClick={() => { if (isImportingAISong) return; importSongFromFile(); }}
                    aria-disabled={isImportingAISong}
                    aria-label="Load project from JSON"
                    className={`h-6 px-2 text-[10px] font-bold text-blue-400 bg-zinc-900 border border-blue-900/50 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded ${isImportingAISong ? 'opacity-50 cursor-not-allowed' : 'hover:bg-blue-950/30 hover:scale-105 active:scale-95'}`}
                    title={isImportingAISong ? "Cannot load while importing AI song" : "Load from JSON"}
                >
                    <span aria-hidden="true">📂 LOAD</span>
                </button>
                <HelpTip topicId="rbs-import" position="top">
                <button type="button"
                    onClick={() => { if (isImportingAISong) return; setIsRbsImportModalOpen(true); }}
                    aria-disabled={isImportingAISong}
                    aria-label="Import ReBirth RB-338 .rbs file"
                    className={`h-6 px-2 text-[10px] font-bold text-amber-400 bg-zinc-900 border border-amber-900/50 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded ${isImportingAISong ? 'opacity-50 cursor-not-allowed' : 'hover:bg-amber-950/30 hover:scale-105 active:scale-95'}`}
                    title={isImportingAISong ? "Cannot import while importing AI song" : "Import ReBirth RB-338 file"}
                >
                    <span aria-hidden="true">🎹 Import .rbs</span>
                </button>
                </HelpTip>
                <LoadingButton
                    onClick={() => { if (isImportingAISong) return; exportRbsToFile(); }}
                    aria-disabled={isImportingAISong}
                    isLoading={isExportingRbs}
                    loadingText="Exporting..."
                    aria-label="Export project as ReBirth RB-338 .rbs file"
                    className={`h-6 px-2 text-[10px] font-bold text-orange-400 bg-zinc-900 border border-orange-900/50 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded ${isImportingAISong ? '' : 'hover:bg-orange-950/30 hover:scale-105 active:scale-95'}`}
                    title={isImportingAISong ? "Cannot export while importing AI song" : "Export as ReBirth RB-338 pattern file"}
                >
                    <span aria-hidden="true">💾</span> Export .rbs
                </LoadingButton>
                <HelpTip topicId="smf-import" position="top">
                <button type="button"
                    onClick={() => { if (isImportingAISong) return; setIsSmfImportModalOpen(true); }}
                    aria-disabled={isImportingAISong}
                    aria-label="Import Standard MIDI .mid file"
                    className={`h-6 px-2 text-[10px] font-bold text-cyan-400 bg-zinc-900 border border-cyan-900/50 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded ${isImportingAISong ? 'opacity-50 cursor-not-allowed' : 'hover:bg-cyan-950/30 hover:scale-105 active:scale-95'}`}
                    title={isImportingAISong ? "Cannot import while importing AI song" : "Import Standard MIDI File"}
                >
                    <span aria-hidden="true">🎼 Import .mid</span>
                </button>
                </HelpTip>
                <LoadingButton
                    onClick={() => { if (isImportingAISong) return; exportSmfToFile(); }}
                    aria-disabled={isImportingAISong}
                    isLoading={isExportingSmf}
                    loadingText="Exporting..."
                    aria-label="Export project as Standard MIDI .mid file"
                    className={`h-6 px-2 text-[10px] font-bold text-teal-400 bg-zinc-900 border border-teal-900/50 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded ${isImportingAISong ? '' : 'hover:bg-teal-950/30 hover:scale-105 active:scale-95'}`}
                    title={isImportingAISong ? "Cannot export while importing AI song" : "Export as Standard MIDI file"}
                >
                    <span aria-hidden="true">💾</span> Export .mid
                </LoadingButton>
                <button type="button"
                    onClick={() => { if (isImportingAISong) return; setIsExportModalOpen(true); }}
                    aria-disabled={isImportingAISong}
                    aria-label="Export dry stems as ZIP"
                    className={`h-6 px-2 text-[10px] font-bold text-cyan-400 bg-zinc-900 border border-cyan-900/50 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded ${isImportingAISong ? 'opacity-50 cursor-not-allowed' : 'hover:bg-cyan-950/30 hover:scale-105 active:scale-95'}`}
                    title={isImportingAISong ? "Cannot export while importing AI song" : "Export dry stems (WAV ZIP)"}
                >
                    <span aria-hidden="true">🎚 Export Stems</span>
                </button>
                <button type="button"
                    onClick={() => stageStore.set('export')}
                    aria-label="Export video"
                    className="h-6 px-2 text-[10px] font-bold text-pink-400 bg-zinc-900 border border-pink-900/50 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded hover:bg-pink-950/30 hover:scale-105 active:scale-95"
                    title="Export the song as a video clip (MP4)"
                >
                    <span aria-hidden="true">🎬 Export Video</span>
                </button>
                <button type="button"
                    onClick={() => !isImportingAISong && setIsAISongModalOpen(true)}
                    aria-disabled={isImportingAISong}
                    className={`h-6 px-2 text-[10px] font-bold bg-zinc-900 border min-w-[130px] transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded ${
                        isImportingAISong 
                            ? 'text-yellow-400 border-yellow-900/50 cursor-wait' 
                            : 'text-emerald-400 border-emerald-900/50 hover:bg-emerald-950/30 hover:scale-105 active:scale-95'
                    }`}
                    title={isImportingAISong 
                        ? `Importing: ${aiImportStage || 'processing'}... ${aiImportProgress}%` 
                        : "Import AI-generated song (Claude, Gemini, Jules, Copilot)"
                    }
                    aria-label={isImportingAISong ? "Importing AI song" : "Import AI-generated song"}
                >
                    {isImportingAISong ? (
                        <span className="flex items-center gap-1">
                            <span className="animate-spin" aria-hidden="true">⏳</span>
                            <span>{aiImportStage === 'parsing' && 'Parsing...'}
                            {aiImportStage === 'validating' && 'Validating...'}
                            {aiImportStage === 'converting' && 'Converting...'}
                            {aiImportStage === 'uploading' && 'Uploading...'}
                            {aiImportStage === 'loading' && 'Loading...'}
                            {aiImportStage === 'complete' && 'Done!'}
                            {aiImportStage === 'error' && 'Failed'}
                            {!aiImportStage && 'Processing...'} {aiImportProgress}%</span>
                        </span>
                    ) : (
                        <span><span aria-hidden="true">🤖</span> Import AI Song</span>
                    )}
                </button>
                <button type="button"
                    onClick={() => { if (isImportingAISong) return; setIsCloudLibraryOpen(true); }}
                    aria-disabled={isImportingAISong}
                    className={`h-6 px-2 text-[10px] font-bold text-purple-400 bg-zinc-900 border border-purple-900/50 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded ${isImportingAISong ? 'opacity-50 cursor-not-allowed' : 'hover:bg-purple-950/30 hover:scale-105 active:scale-95'}`}
                    title={isImportingAISong ? "Importing AI song..." : "Cloud Library"}
                    aria-label="Open Cloud Library"
                >
                    <span aria-hidden="true">☁️ CLOUD</span>
                </button>
            </div>

            {/* Right: Utility Toggles */}
            <div className="flex items-center gap-2">
                <div className="flex flex-col items-center justify-center gap-1 min-w-[60px]">
                    <button type="button"
                        onClick={handleAutoMix}
                        className="bg-zinc-800 text-xs text-yellow-400 font-bold font-orbitron px-2 py-0.5 border border-yellow-500/50 hover:bg-yellow-900/50 hover:border-yellow-400 shadow-[0_0_5px_rgba(250,204,21,0.2)] transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded hover:scale-105 active:scale-95"
                        title="Auto-Mix Assistant (AI Panning & Leveling)"
                        aria-label="Auto-Mix Assistant"
                    >
                        <span aria-hidden="true">✨ AUTO-MIX</span>
                    </button>
                </div>
                <div className="flex flex-col items-center justify-center gap-1 min-w-[60px]">
                    <label className="sr-only" htmlFor="reverb-type-select">Master Reverb Type</label>
                    <select
                        id="reverb-type-select"
                        value={reverbType} onChange={handleReverbType}
                        className="bg-zinc-800 text-xs text-gray-300 px-1 py-0.5 border border-gray-700 cursor-pointer uppercase transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded"
                        title="Master Reverb Type"
                    >
                        <option value="room">Room</option>
                        <option value="plate">Plate</option>
                        <option value="hall">Hall</option>
                    </select>
                </div>
                <div className="flex flex-col items-center justify-center gap-1 min-w-[60px]">
                    <div className="flex items-center gap-1">
                        <input
                            type="range" min="0" max="1" step="0.01"
                            value={masterSaturation} onChange={handleMasterSaturation} onKeyDown={handleMasterSaturationKeyDown} onDoubleClick={handleMasterSaturationReset}
                            {...masterMidiProps('saturation')}
                            className="w-16 h-1 bg-zinc-800 appearance-none cursor-pointer transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-lg"
                            aria-label="Master Saturation"
                            title={`Warmth: ${Math.round(masterSaturation * 100)}%`}
                            aria-valuetext={`${Math.round(masterSaturation * 100)}%`}
                        />
                        <MidiBadge mapped={isMasterMapped('saturation')} active={isMasterActive('saturation')} />
                    </div>
                </div>
                <div className="flex flex-col items-center justify-center gap-1 min-w-[60px]">
                    <div className="flex items-center gap-1">
                        <input
                            type="range" min="0" max="1.5" step="0.01"
                            value={masterVolume} onChange={handleMasterVolume} onKeyDown={handleMasterVolumeKeyDown} onDoubleClick={handleMasterVolumeReset}
                            {...masterMidiProps('volume')}
                            className="w-16 h-1 bg-zinc-800 appearance-none cursor-pointer transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-lg"
                            aria-label="Master Volume"
                            title={`Volume: ${Math.round(masterVolume * 100)}%`}
                            aria-valuetext={`${Math.round(masterVolume * 100)}%`}
                        />
                        <MidiBadge mapped={isMasterMapped('volume')} active={isMasterActive('volume')} />
                    </div>
                </div>
                <div className="flex flex-col items-center justify-center gap-1 min-w-[60px]">
                    <div className="flex items-center gap-1">
                        <input
                            type="range" min="-1" max="1" step="0.01"
                            value={globalPan} onChange={handleGlobalPan} onKeyDown={handleGlobalPanKeyDown} onDoubleClick={handleGlobalPanReset}
                            {...masterMidiProps('pan')}
                            className="w-16 h-1 bg-zinc-800 appearance-none cursor-pointer transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-lg"
                            aria-label="Global Pan"
                            title={`Pan: ${globalPan === 0 ? 'Center' : globalPan < 0 ? Math.round(Math.abs(globalPan) * 100) + '% L' : Math.round(globalPan * 100) + '% R'}`}
                            aria-valuetext={`${globalPan === 0 ? 'Center' : globalPan < 0 ? Math.round(Math.abs(globalPan) * 100) + '% Left' : Math.round(globalPan * 100) + '% Right'}`}
                        />
                        <MidiBadge mapped={isMasterMapped('pan')} active={isMasterActive('pan')} />
                    </div>
                </div>

                <div className="w-px h-4 bg-gray-700 mx-1" />

                {/* Tape Stop Button */}
                <button type="button"
                    onClick={() => { audioEngine?.triggerTapeStop?.(2.0); }}
                    className="h-6 px-2 bg-amber-900/80 hover:bg-amber-800 text-amber-200 hover:text-amber-100 border border-amber-700 text-[10px] font-bold uppercase tracking-wider transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded hover:scale-105 active:scale-95"
                    title="Tape Stop (Escape)"
                    aria-label="Trigger Tape Stop Effect"
                >
                    <span aria-hidden="true">Tape Stop</span>
                </button>

                <div className="w-px h-4 bg-gray-700 mx-1" />

                {/* Gamepad Toggle */}
                <button type="button"
                    onClick={() => setShowGamepadDebug(true)}
                    className="h-6 w-6 bg-zinc-800 hover:bg-zinc-700 text-slate-400 hover:text-slate-200 border border-zinc-700 flex items-center justify-center transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded hover:scale-105 active:scale-95"
                    title="Gamepad Debugger"
                    aria-label="Open Gamepad Debugger"
                >
                    <span className="text-xs" aria-hidden="true">🎮</span>
                </button>

                {/* AudioWorklet Fallback Toggle */}
                <button type="button"
                    onClick={handleAudioWorkletToggle}
                    className={`h-6 px-2 text-[10px] font-mono border transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded hover:scale-105 active:scale-95 ${forceScriptProcessorFallback ? 'bg-yellow-900/30 text-yellow-400 border-yellow-900/50' : 'bg-zinc-800 text-gray-500 border-zinc-700'}`}
                    title={forceScriptProcessorFallback ? "Using ScriptProcessor fallback" : "Using AudioWorklet"}
                    aria-pressed={forceScriptProcessorFallback}
                    aria-label={forceScriptProcessorFallback ? "Disable ScriptProcessor fallback" : "Enable ScriptProcessor fallback"}
                >
                    {forceScriptProcessorFallback ? <><span aria-hidden="true">⚠️</span> AW</> : <><span aria-hidden="true">🔊</span> AW</>}
                </button>

                <button type="button"
                    onClick={cycleTexture}
                    aria-pressed={texture !== 'off'}
                    aria-label={`Surface texture: ${textureLabel[texture]}. Click to cycle.`}
                    title={`Surface texture (${texture}). Cycles off → film grain → circuit.`}
                    className={`h-6 px-2 text-[9px] font-mono font-bold border transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded hover:scale-105 active:scale-95 ${
                        texture !== 'off'
                            ? 'bg-cyan-950/50 text-cyan-300 border-cyan-800/60'
                            : 'bg-zinc-800 text-gray-500 border-zinc-700'
                    }`}
                >
                    {textureLabel[texture]}
                </button>

                <div className="w-px h-4 bg-gray-700 mx-1" />

                {/* Edit history (#1597 P2) */}
                <button type="button"
                    onClick={() => historyPanelStore.set((open) => !open)}
                    className="h-6 px-2 bg-zinc-800 text-gray-400 hover:text-white hover:bg-zinc-700 border border-zinc-600 flex items-center justify-center font-mono font-bold text-[9px] transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded hover:scale-105 active:scale-95"
                    aria-label="Edit history — every undoable step, with jump-to"
                    title="Edit history"
                    data-testid="history-toggle"
                >
                    HIST
                </button>

                {/* SET mode (#1818) */}
                <button type="button"
                    onClick={() => setPanelStore.set((open) => !open)}
                    className="h-6 px-2 bg-zinc-800 text-gray-400 hover:text-white hover:bg-zinc-700 border border-zinc-600 flex items-center justify-center font-mono font-bold text-[9px] transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded hover:scale-105 active:scale-95"
                    aria-label="Set list: several songs in one mix"
                    title="Set list"
                    data-testid="set-toggle"
                >
                    SET
                </button>

                {/* Help Button */}
                <button type="button"
                    onClick={() => {
                        helpDiscoveryStore.openHelp({ tab: 'search' });
                        setIsShortcutsHelpOpen(true);
                    }}
                    className="h-6 w-6 bg-zinc-800 text-gray-400 hover:text-white hover:bg-zinc-700 border border-zinc-600 flex items-center justify-center font-bold text-xs transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded hover:scale-105 active:scale-95"
                    aria-label="Help — search workflows and shortcuts (?)"
                    title="Help (?)"
                >
                    ?
                </button>

                {supportsScreenWakeLock() && (
                    <button type="button"
                        onClick={() => setKeepScreenAwake(!keepAwake)}
                        aria-pressed={keepAwake}
                        aria-label="Keep screen awake while playing, on STAGE, recording or rendering"
                        title={keepAwake ? 'The screen stays on while playing, on STAGE, recording or rendering' : 'The screen may sleep while the song plays'}
                        className={`h-6 px-2 text-[9px] font-mono font-bold border transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded hover:scale-105 active:scale-95 ${
                            keepAwake
                                ? 'bg-cyan-950/50 text-cyan-300 border-cyan-800/60'
                                : 'bg-zinc-800 text-gray-500 border-zinc-700'
                        }`}
                    >
                        AWAKE
                    </button>
                )}
            </div>
        </div>
    );
});
