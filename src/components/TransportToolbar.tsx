import React, { memo, useRef } from 'react'
import { useHeaderHeightVar } from '../hooks/useHeaderHeightVar'
import { useRecordTitle } from '../hooks/useRecordTitle'
import { CloudStatus } from './CloudStatus'
import { ScaleSelector } from './ScaleSelector'
import type { ScaleDefinition } from '../utils/musicTheory'
import type { SongSnapshot } from '../constants/appDefaults'
import { midiMapStore, useMidiMapStore } from '../stores/midiMapStore'
import { useTransportSyncStore } from '../stores/transportSyncStore'
import { mixPanelStore } from '../stores/mixPanelStore';
import { stageStore } from '../stores/stageStore';
import { useValueStore } from '../stores/valueStore';
import { RoomButton } from './RoomButton';
import { HelpTip } from './help/HelpTip'
import { TransportSyncControls } from './TransportSyncControls'
import { MeterControls } from './transport/MeterControls'
import { MetronomeControls } from './transport/MetronomeControls'

interface TransportToolbarProps {
    songStorage: (SongSnapshot | null)[]
    activeSongSlot: number | null
    tempo: number
    isRecording: boolean
    isPlaying: boolean
    isSongModeOpen: boolean
    isSessionOpen?: boolean
    isArrangementOpen?: boolean
    is3DMode: boolean
    loadSong: (slot: number) => void
    handleSaveSong: (slot: number) => Promise<void>
    handleClearPattern: () => void
    handleTempoHoldStart: (direction: number) => void
    handleTempoHoldEnd: () => void
    handleTempoKeyDown: (e: React.KeyboardEvent, direction: number) => void
    handlePanic: () => void
    handlePlayToggle: () => void
    setIsRecording: React.Dispatch<React.SetStateAction<boolean>>
    setIsSongModeOpen: React.Dispatch<React.SetStateAction<boolean>>
    setIsSessionOpen?: React.Dispatch<React.SetStateAction<boolean>>
    setIsArrangementOpen?: React.Dispatch<React.SetStateAction<boolean>>
    setIs3DMode: React.Dispatch<React.SetStateAction<boolean>>
    currentScale: ScaleDefinition | null
    setCurrentScale: (scale: ScaleDefinition | null) => void
    /** Optional always-visible engine status indicator rendered in the left cluster. */
    engineStatus?: React.ReactNode
    /** Toggle compact touch layout (mobile-friendly). */
    onToggleCompact?: () => void
    /** When true, tempo controls are read-only (MIDI slave). */
    tempoLocked?: boolean
    /** Override play button label in slave mode. */
    playLabel?: string
    isCompactLayout?: boolean
}

export const TransportToolbar = memo(function TransportToolbar({
    songStorage,
    activeSongSlot,
    tempo,
    isRecording,
    isPlaying,
    isSongModeOpen,
    isSessionOpen = false,
    isArrangementOpen = false,
    is3DMode,
    loadSong,
    handleSaveSong,
    handleClearPattern,
    handleTempoHoldStart,
    handleTempoHoldEnd,
    handleTempoKeyDown,
    handlePanic,
    handlePlayToggle,
    setIsRecording,
    setIsSongModeOpen,
    setIsSessionOpen,
    setIsArrangementOpen,
    setIs3DMode,
    currentScale,
    setCurrentScale,
    engineStatus,
    onToggleCompact,
    isCompactLayout = false,
    tempoLocked = false,
    playLabel,
}: TransportToolbarProps) {
    const { learnMode, inputAvailable } = useMidiMapStore();
    const { telemetry } = useTransportSyncStore();
    const isMixOpen = useValueStore(mixPanelStore);
    const recordTitle = useRecordTitle(isRecording);
    const displayTempo =
        tempoLocked && telemetry.measuredBpm != null
            ? Math.round(telemetry.measuredBpm)
            : tempo;

    const handleSongSlotKeyDown = (e: React.KeyboardEvent, slot: number, isSaved: boolean) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (isSaved) loadSong(slot);
            else void handleSaveSong(slot);
            return;
        }
        let next = -1;
        if (e.key === 'ArrowRight') next = (slot + 1) % 4;
        else if (e.key === 'ArrowLeft') next = (slot - 1 + 4) % 4;
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = 3;
        if (next !== -1) {
            e.preventDefault();
            (e.currentTarget.parentElement?.querySelector(`[data-song-slot="${next}"]`) as HTMLButtonElement | null)?.focus();
        }
    };

    const headerRef = useRef<HTMLElement>(null)
    useHeaderHeightVar(headerRef)

    return (
        <header ref={headerRef} className="transport-toolbar min-h-12 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2 sm:px-4 py-1 hyphon-toolbar-shell border-b shrink-0 relative w-full z-30">
            {/* Left: Logo + Song Tabs */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 min-w-0">
                <h1 className="text-lg font-bold font-orbitron text-cyan-400 tracking-widest hidden md:block drop-shadow-[0_0_8px_rgba(6,182,212,0.6)]">HYPHON</h1>
                
                {/* Song Slots */}
                <div className="flex items-center gap-1 hyphon-inset-well p-1.5" role="group" aria-label="Song slots">
                    <span className="text-[9px] text-gray-600 font-mono uppercase px-1 mr-1">SONG</span>
                    {[0, 1, 2, 3].map(slot => {
                        const isSaved = !!songStorage[slot];
                        const isActive = activeSongSlot === slot;
                        return (
                            <button type="button"
                                key={slot}
                                data-song-slot={slot}
                                onClick={() => { if (isSaved) loadSong(slot); else void handleSaveSong(slot); }} 
                                onContextMenu={(e) => { e.preventDefault(); void handleSaveSong(slot); }}
                                onKeyDown={(e) => handleSongSlotKeyDown(e, slot, isSaved)}
                                title={`Song Slot ${slot + 1}`}
                                className={`w-7 h-6 text-xs font-mono transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded hover:scale-105 active:scale-95 ${isActive ? 'bg-cyan-500 text-black font-bold shadow-[0_0_10px_rgba(6,182,212,0.6)]' : (isSaved ? 'bg-cyan-900/40 text-cyan-300 border border-cyan-700/50 hover:bg-cyan-800/50' : 'bg-zinc-900 text-zinc-600 border border-zinc-800 hover:border-zinc-700')}`}
                                aria-label={`Song Slot ${slot + 1}`} 
                                aria-pressed={isActive}
                            >
                                {slot + 1}
                            </button>
                        );
                    })}
                </div>

                {/* Cloud Status */}
                <div className="flex items-center gap-2">
                    <CloudStatus />
                </div>

                {/* Engine Status Pills */}
                {engineStatus && (
                    <div className="flex flex-wrap items-center gap-1 min-w-0">
                        {engineStatus}
                    </div>
                )}
            </div>

            {/* Center: Transport Controls (desktop / tablet) */}
            <div className="hidden sm:flex flex-wrap items-center gap-x-3 gap-y-1">
                {/* Play/Stop Button */}
                <button type="button"
                    onClick={handlePlayToggle}
                    aria-pressed={isPlaying}
                    aria-label={isPlaying ? "Stop Playback" : "Start Playback"}
                    title={isPlaying ? "Stop Playback (Space)" : "Start Playback (Space)"}
                    className={`h-8 px-5 font-orbitron text-sm font-bold tracking-wider transition-all duration-150 shadow-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-md hover:scale-105 active:scale-95 ${isPlaying ? 'bg-red-600 hover:bg-red-500 text-white shadow-[0_0_15px_rgba(220,38,38,0.5)] border border-red-400' : 'bg-green-600 hover:bg-green-500 text-white shadow-[0_0_15px_rgba(22,163,74,0.4)] border border-green-400'}`}
                >
                    {isPlaying ? '■ STOP' : (playLabel ?? '▶ PLAY')}
                </button>

                {/* Record Button */}
                <button type="button"
                    onClick={() => setIsRecording(!isRecording)}
                    aria-pressed={isRecording} 
                    aria-label="Toggle Recording" 
                    title={recordTitle}
                    className={`h-8 w-10 font-orbitron text-xs font-bold tracking-wide transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-md hover:scale-105 active:scale-95 ${isRecording ? 'bg-red-600 text-white animate-pulse shadow-[0_0_15px_rgba(220,38,38,0.6)] border border-red-400' : 'bg-zinc-800 hover:bg-zinc-700 text-red-500 border border-zinc-700 hover:border-red-900/50'}`}
                >
                    REC
                </button>

                {/* Divider */}
                <div className="w-px h-5 bg-gray-700 mx-1" />

                {/* BPM Control */}
                <div className="flex items-center gap-1.5">
                    <span className="text-[9px] text-gray-500 font-mono uppercase tracking-wider">BPM</span>
                    <div className="flex items-center bg-zinc-950 rounded-md border border-zinc-800 shadow-[inset_0_1px_2px_rgba(0,0,0,0.5)]">
                        <button type="button"
                            onMouseDown={() => !tempoLocked && handleTempoHoldStart(-1)}
                            onMouseUp={handleTempoHoldEnd}
                            onMouseLeave={handleTempoHoldEnd}
                            onKeyDown={(e) => !tempoLocked && handleTempoKeyDown(e, -1)}
                            disabled={tempoLocked}
                            className="w-6 h-7 text-cyan-500 hover:text-cyan-400 font-bold text-sm border-r border-zinc-800 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-l-md hover:bg-zinc-900/50 hover:scale-105 active:scale-95 disabled:opacity-40 disabled:pointer-events-none"
                            title="Decrease Tempo"
                            aria-label="Decrease Tempo"
                        >
                            <span aria-hidden="true">−</span>
                        </button>
                        <span 
                            className="w-12 text-center font-mono text-cyan-300 text-sm font-semibold" 
                            role="status" 
                            aria-live="polite" 
                            aria-label={`Tempo: ${displayTempo} BPM`}
                        >
                            {displayTempo}
                        </span>
                        <button type="button"
                            onMouseDown={() => !tempoLocked && handleTempoHoldStart(1)}
                            onMouseUp={handleTempoHoldEnd}
                            onMouseLeave={handleTempoHoldEnd}
                            onKeyDown={(e) => !tempoLocked && handleTempoKeyDown(e, 1)}
                            disabled={tempoLocked}
                            className="w-6 h-7 text-cyan-500 hover:text-cyan-400 font-bold text-sm border-l border-zinc-800 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-r-md hover:bg-zinc-900/50 hover:scale-105 active:scale-95 disabled:opacity-40 disabled:pointer-events-none"
                            title="Increase Tempo"
                            aria-label="Increase Tempo"
                        >
                            <span aria-hidden="true">+</span>
                        </button>
                    </div>
                    <MetronomeControls tempoLocked={tempoLocked} />
                </div>

                {/* Divider */}
                <div className="w-px h-5 bg-gray-700 mx-1" />

                {/* Pattern length / time signature / swing */}
                <MeterControls />

                {/* Divider */}
                <div className="w-px h-5 bg-gray-700 mx-1 hidden lg:block" />

                <TransportSyncControls />

                {/* Divider */}
                <div className="w-px h-5 bg-gray-700 mx-1" />

                {/* Key Lock / Scale Selector */}
                <ScaleSelector currentScale={currentScale} onChange={setCurrentScale} />

                <div className="w-px h-5 bg-gray-700 mx-1" />

                <button
                    type="button"
                    onClick={() => midiMapStore.toggleLearnMode()}
                    aria-pressed={learnMode}
                    aria-label="Toggle MIDI Learn"
                    title={learnMode ? 'MIDI Learn ON — touch a control, then move a controller knob' : 'MIDI Learn — map controller knobs to parameters'}
                    className={`h-7 px-2 font-orbitron text-[9px] font-bold tracking-wide transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-500 rounded-md ${
                        learnMode
                            ? 'bg-purple-600 text-white animate-pulse border border-purple-400 shadow-[0_0_10px_rgba(168,85,247,0.5)]'
                            : 'bg-zinc-800 text-purple-400 border border-zinc-700 hover:bg-purple-950/40'
                    }`}
                >
                    MIDI{inputAvailable ? '' : ' ○'}
                </button>
                <button
                    type="button"
                    onClick={() => midiMapStore.setPanelOpen(true)}
                    aria-label="Open MIDI Map"
                    title="View / clear MIDI mappings"
                    className="h-7 px-2 text-[9px] font-bold text-purple-300 bg-zinc-900 border border-purple-900/50 rounded-md hover:bg-purple-950/40"
                >
                    MAP
                </button>
            </div>
            <div className="flex flex-wrap items-center gap-1 sm:gap-2">
                {onToggleCompact && (
                    <button
                        type="button"
                        onClick={onToggleCompact}
                        aria-pressed={isCompactLayout}
                        aria-label={isCompactLayout ? 'Switch to comfortable layout' : 'Switch to compact touch layout'}
                        title={isCompactLayout ? 'Comfortable layout' : 'Compact touch layout'}
                        className={`h-8 min-w-[2.5rem] px-2 text-[10px] font-bold border rounded-md touch-manipulation focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                            isCompactLayout
                                ? 'bg-cyan-900/50 text-cyan-200 border-cyan-600'
                                : 'bg-zinc-900 text-gray-400 border-zinc-700'
                        }`}
                    >
                        {isCompactLayout ? 'CMP' : 'FIT'}
                    </button>
                )}
                {/* Clear Button */}
                <button type="button"
                    onClick={handleClearPattern} 
                    className="h-7 px-3 text-xs font-bold text-red-400 border border-red-900/50 bg-gradient-to-r from-red-950/30 to-red-900/20 hover:bg-red-900/30 transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-md hover:scale-105 active:scale-95"
                    aria-label="Clear Current Pattern" 
                    title="Clear Current Pattern"
                >
                    CLEAR
                </button>

                {/* Divider */}
                <div className="w-px h-5 bg-gray-700 mx-1" />

                {/* Song Mode Toggle */}
                <HelpTip topicId="song-mode" position="bottom">
                <button type="button"
                    onClick={() => setIsSongModeOpen(!isSongModeOpen)}
                    aria-pressed={isSongModeOpen} 
                    aria-label="Toggle Song Mode" 
                    title={isSongModeOpen ? "Close Song Mode" : "Open Song Mode"}
                    className={`h-7 px-3 font-orbitron text-xs font-bold tracking-wide transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-md hover:scale-105 active:scale-95 ${isSongModeOpen ? 'bg-purple-600 text-white shadow-[0_0_10px_rgba(147,51,234,0.5)] border border-purple-400' : 'bg-zinc-800 text-gray-400 border border-zinc-700 hover:bg-zinc-700 hover:text-gray-300'}`}
                >
                    SONG
                </button>
                </HelpTip>

                {setIsSessionOpen && (
                <HelpTip topicId="session-launcher" position="bottom">
                <button type="button"
                    onClick={() => setIsSessionOpen(!isSessionOpen)}
                    aria-pressed={isSessionOpen}
                    aria-label="Toggle Session Launcher"
                    title={isSessionOpen ? "Close Session Launcher" : "Open Session Launcher"}
                    className={`h-7 px-3 font-orbitron text-xs font-bold tracking-wide transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-md hover:scale-105 active:scale-95 ${isSessionOpen ? 'bg-cyan-600 text-white shadow-[0_0_10px_rgba(6,182,212,0.5)] border border-cyan-400' : 'bg-zinc-800 text-gray-400 border border-zinc-700 hover:bg-zinc-700 hover:text-gray-300'}`}
                >
                    CLIP
                </button>
                </HelpTip>
                )}

                {setIsArrangementOpen && (
                <button type="button"
                    onClick={() => setIsArrangementOpen(!isArrangementOpen)}
                    aria-pressed={isArrangementOpen}
                    aria-label="Toggle Arrangement"
                    title={isArrangementOpen ? "Close Arrangement timeline" : "Open Arrangement timeline"}
                    className={`h-7 px-3 font-orbitron text-xs font-bold tracking-wide transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-md hover:scale-105 active:scale-95 ${isArrangementOpen ? 'bg-purple-600 text-white shadow-[0_0_10px_rgba(147,51,234,0.5)] border border-purple-400' : 'bg-zinc-800 text-gray-400 border border-zinc-700 hover:bg-zinc-700 hover:text-gray-300'}`}
                >
                    ARR
                </button>
                )}

                <button type="button"
                    onClick={() => mixPanelStore.set((open) => !open)}
                    aria-pressed={isMixOpen}
                    aria-label="Toggle Mixer"
                    title={isMixOpen ? "Close the mixer" : "Open the mixer: fader, pan, EQ and sends of every track"}
                    className={`${isCompactLayout ? 'mobile-tap-target ' : ''}h-7 px-3 font-orbitron text-xs font-bold tracking-wide transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-md hover:scale-105 active:scale-95 ${isMixOpen ? 'bg-purple-600 text-white shadow-[0_0_10px_rgba(147,51,234,0.5)] border border-purple-400' : 'bg-zinc-800 text-gray-400 border border-zinc-700 hover:bg-zinc-700 hover:text-gray-300'}`}
                >
                    MIX
                </button>

                {/* 3D Toggle */}
                <button type="button"
                    onClick={() => setIs3DMode(!is3DMode)}
                    aria-pressed={is3DMode}
                    aria-label="Toggle 3D Studio View"
                    title={is3DMode ? "Exit 3D Studio" : "Enter 3D Studio"}
                    className={`h-7 w-8 font-orbitron text-xs font-bold transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-md hover:scale-105 active:scale-95 ${is3DMode ? 'bg-cyan-600 text-white border border-cyan-400 shadow-[0_0_10px_rgba(6,182,212,0.5)]' : 'bg-zinc-800 text-cyan-500 border border-zinc-700 hover:bg-zinc-700'}`}
                >
                    3D
                </button>

                <button type="button"
                    onClick={() => stageStore.set('live')}
                    aria-label="Open STAGE"
                    title="STAGE: full-screen visuals played by the song (Esc leaves)"
                    className="h-7 px-3 font-orbitron text-xs font-bold tracking-wide transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-md hover:scale-105 active:scale-95 bg-zinc-800 text-pink-400 border border-zinc-700 hover:bg-zinc-700"
                >
                    STAGE
                </button>

                <RoomButton />

                {/* Panic Button */}
                <button type="button"
                    onClick={handlePanic} 
                    aria-label="Panic Stop All Notes" 
                    className="h-7 w-7 bg-red-950/50 hover:bg-red-900/70 text-red-500 border border-red-900/50 flex items-center justify-center font-bold text-xs transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-md hover:scale-105 active:scale-95"
                    title="Panic Stop All Notes"
                >
                    <span aria-hidden="true">!</span>
                </button>
            </div>
        </header>
    );
});
