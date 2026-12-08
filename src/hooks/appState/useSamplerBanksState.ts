import { useEffect, useMemo, useRef } from 'react'
import type { AudioEngine } from '../../types'
import { samplerBanksStore, useSamplerBanksStore } from '../../stores/samplerBanksStore'

export function useSamplerBanksState(audioEngine: AudioEngine | null) {
    const trackStorage = useSamplerBanksStore(s => s.trackStorage);
    const activeTrackSlots = useSamplerBanksStore(s => s.activeTrackSlots);
    const songStorage = useSamplerBanksStore(s => s.songStorage);
    const activeSongSlot = useSamplerBanksStore(s => s.activeSongSlot);
    const activeAlignment = useSamplerBanksStore(s => s.activeAlignment);
    const activeSamplerBank = useSamplerBanksStore(s => s.activeSamplerBank);
    const sampleBuffers = useSamplerBanksStore(s => s.sampleBuffers);
    const ttsPhrases = useSamplerBanksStore(s => s.ttsPhrases);

    // Refs aren't strictly reactive, but we need to return them for the shim
    const trackStorageRef = samplerBanksStore.getSnapshot().trackStorageRef;
    const activeTrackSlotsRef = samplerBanksStore.getSnapshot().activeTrackSlotsRef;
    const activeSamplerBankRef = samplerBanksStore.getSnapshot().activeSamplerBankRef;
    const lastSamplerMidiRef = samplerBanksStore.getSnapshot().lastSamplerMidiRef;
    const lastSamplerFormantRef = samplerBanksStore.getSnapshot().lastSamplerFormantRef;
    const sliceHighlightRef = samplerBanksStore.getSnapshot().sliceHighlightRef;

    const setTrackStorage = samplerBanksStore.setTrackStorage;
    const setActiveTrackSlots = samplerBanksStore.setActiveTrackSlots;
    const setSongStorage = samplerBanksStore.setSongStorage;
    const setActiveSongSlot = samplerBanksStore.setActiveSongSlot;
    const setActiveAlignment = samplerBanksStore.setActiveAlignment;
    const setActiveSamplerBank = samplerBanksStore.setActiveSamplerBank;
    const setSampleBuffers = samplerBanksStore.setSampleBuffers;
    const setTtsPhrases = samplerBanksStore.setTtsPhrases;

    // When the active bank changes, show that bank's alignment from the engine.
    // This writes to the sampler-banks store, so it runs after commit rather
    // than during render: a store write in render notifies every subscriber
    // (other components, the collab runtime) mid-render and can feed a
    // nested-update loop (React #185). Only bank changes sync; a phrase edit
    // re-renders here without touching the alignment.
    const alignmentBankRef = useRef(activeSamplerBank);
    useEffect(() => {
        if (alignmentBankRef.current === activeSamplerBank) return;
        alignmentBankRef.current = activeSamplerBank;
        if (audioEngine?.getAlignment) {
            setActiveAlignment(audioEngine.getAlignment(activeSamplerBank));
        }
    }, [audioEngine, activeSamplerBank, setActiveAlignment]);

    // Derived state
    const loadedBanks = useMemo(() => sampleBuffers.map(b => !!b), [sampleBuffers]);

    const multisampleReady = useMemo(() =>
        sampleBuffers.map((_, i) => audioEngine?.isMultisampleReady?.(i) ?? false),
        [audioEngine, sampleBuffers]
    );
    const multisampleProcessing = useMemo(() =>
        sampleBuffers.map((_, i) => {
            const bank = audioEngine?.getMultisampleBank?.(i);
            return bank?.isProcessing ?? false;
        }),
        [audioEngine, sampleBuffers]
    );

    return {
        trackStorage, setTrackStorage, trackStorageRef,
        activeTrackSlots, setActiveTrackSlots, activeTrackSlotsRef,
        songStorage, setSongStorage,
        activeSongSlot, setActiveSongSlot,
        activeSamplerBank, setActiveSamplerBank, activeSamplerBankRef,
        activeAlignment, setActiveAlignment,
        sampleBuffers, setSampleBuffers,
        loadedBanks,
        multisampleReady,
        multisampleProcessing,
        ttsPhrases, setTtsPhrases,
        lastSamplerMidiRef,
        lastSamplerFormantRef,
        sliceHighlightRef,
    }
}
