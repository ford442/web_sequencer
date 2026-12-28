import { useCallback, useEffect, useRef } from 'react'
import type { AudioEngine } from '../../types'
import { nudgePatternLength } from '../../utils/meterActions'
import { ensureRunning } from '../../audio/runtime/AudioRuntime'
import { redoHuman, undoHuman } from '../../collab/liveProject'
import { midiNoteOut } from '../../midi/noteOut'

export function useTransportHandlers(deps: {
    isInitialized: boolean;
    isReady: boolean;
    initializeAudio: () => Promise<void>;
    setIsInitialized: React.Dispatch<React.SetStateAction<boolean>>;
    audioEngine: AudioEngine | null;
    setSchedPlaying: React.Dispatch<React.SetStateAction<boolean>>;
    setTempo: React.Dispatch<React.SetStateAction<number>>;
    activeKeyboardNotesRef: React.MutableRefObject<Map<string, number>>;
}) {
    const {
        isInitialized, isReady, initializeAudio, setIsInitialized,
        audioEngine, setSchedPlaying, setTempo,
        activeKeyboardNotesRef,
    } = deps;

    const tempoHoldIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const tempoHoldTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const adjustTempo = useCallback((direction: number) => {
        setTempo(t => Math.max(30, Math.min(300, t + direction)));
    }, [setTempo]);

    const handleTempoHoldStart = useCallback((direction: number) => {
        adjustTempo(direction);
        tempoHoldTimeoutRef.current = setTimeout(() => {
            tempoHoldIntervalRef.current = setInterval(() => { adjustTempo(direction); }, 50);
        }, 300);
    }, [adjustTempo]);

    const handleTempoHoldEnd = useCallback(() => {
        if (tempoHoldTimeoutRef.current) { clearTimeout(tempoHoldTimeoutRef.current); tempoHoldTimeoutRef.current = null; }
        if (tempoHoldIntervalRef.current) { clearInterval(tempoHoldIntervalRef.current); tempoHoldIntervalRef.current = null; }
    }, []);

    const handleTempoKeyDown = useCallback((e: React.KeyboardEvent, direction: number) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            adjustTempo(direction);
        }
    }, [adjustTempo]);

    const handlePanic = useCallback(() => {
        midiNoteOut.panic();
        if (!audioEngine || !audioEngine.stopAllNotes) return;
        audioEngine.stopAllNotes();
        activeKeyboardNotesRef.current.clear();
    }, [audioEngine, activeKeyboardNotesRef]);

    const handlePlayToggle = useCallback(async () => {
        if (!isInitialized) {
            await initializeAudio();
            setIsInitialized(true);
        }
        const ctx = audioEngine?.context;
        if (ctx?.state === 'suspended') {
            // Never rejects; a failed resume is logged and reported by the runtime.
            await ensureRunning('click', ctx);
        }
        if (!isReady) {
            console.warn('[transport] Audio engine not ready yet — playback may not start');
        }
        setSchedPlaying(prev => !prev);
    }, [isInitialized, initializeAudio, audioEngine, isReady, setSchedPlaying, setIsInitialized]);

    useEffect(() => {
        const handleGlobalKeyDown = (e: KeyboardEvent) => {
            const target = e.target as HTMLElement;
            // A slider takes no text: play and undo work from the fader just moved.
            const inTextField = (target.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'range') || target.tagName === 'TEXTAREA' || target.isContentEditable;

            if (e.code === 'Space') {
                if (inTextField) return;
                e.preventDefault();
                void handlePlayToggle();
                return;
            }

            // Shift + [ / ] steps the pattern length (plain [ / ] shift the live keyboard octave).
            if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey &&
                (e.code === 'BracketLeft' || e.code === 'BracketRight')) {
                if (inTextField) return;
                e.preventDefault();
                nudgePatternLength(e.code === 'BracketRight' ? 1 : -1);
                return;
            }

            // The project's undo: every bound edit this tab's user made (pattern,
            // knobs, mixer, patch bay, automation, arrangement, session), never
            // a peer's or the co-producer's.
            if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
                if (inTextField) return;
                e.preventDefault();
                undoHuman();
                return;
            }

            if (((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'z') ||
                ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y')) {
                if (inTextField) return;
                e.preventDefault();
                redoHuman();
                return;
            }
        };
        window.addEventListener('keydown', handleGlobalKeyDown);
        return () => window.removeEventListener('keydown', handleGlobalKeyDown);
    }, [handlePlayToggle]);

    return {
        adjustTempo,
        handleTempoHoldStart,
        handleTempoHoldEnd,
        handleTempoKeyDown,
        handlePanic,
        handlePlayToggle,
        tempoHoldIntervalRef,
        tempoHoldTimeoutRef,
    };
}
