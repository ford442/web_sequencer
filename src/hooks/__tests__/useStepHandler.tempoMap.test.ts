/** The step handler on a song whose tempo changes (#1828): note lengths, what is synced to the tempo, the PCF patterns and the click. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { CLICK_BPM, CLICK_TEMPO_MAP, expectedStepSeconds } from '@/arrangement/__tests__/clickTrack';
import { createArrangement, placeClip } from '@/arrangement/model';
import { disposeLivePcfInserts } from '@/audio/pcf/pcfInsert';
import { metronome } from '@/audio/metronome/metronome';
import { playingTempo } from '@/sequencer/playingTempo';
import { tempoMapStore } from '@/stores/tempoMapStore';
import { transportMixStore } from '@/stores/transportMixStore';
import type { Note, PartSequence } from '@/types';
import { useStepHandler } from '../useStepHandler';

const ref = <T,>(current: T) => ({ current });
const EMPTY: PartSequence = { steps: Array.from({ length: 32 }, () => null) };
const expected = expectedStepSeconds(256);

function setup(songMode: boolean) {
    const line: PartSequence = { steps: Array.from({ length: 32 }, (_, i): Note | null => (i % 8 === 0 ? { note: 'C3', velocity: 1, length: 8 } : null)) };
    const pattern = {
        partA: line, partB: EMPTY, bass2: EMPTY, kick: line, snare: EMPTY, closedHat: EMPTY, openHat: EMPTY,
        sampler: Array.from({ length: 8 }, () => EMPTY),
    };
    let arrangement = createArrangement(256);
    for (const track of ['partA', 'kick'] as const) {
        arrangement = placeClip(arrangement, { id: track, track, patternSlot: 0, startStep: 0, lengthSteps: 256, loop: true });
    }
    const pcfEffect = { setTransport: vi.fn(), setExternalSteps: vi.fn(), setPatternStep: vi.fn() };
    const engine = {
        context: { currentTime: 0, sampleRate: 48000, state: 'running' }, pcfEffect,
        playSynth: vi.fn(), playDrum: vi.fn(), playSampler: vi.fn(), stopTrackNotes: vi.fn(), open303Engine: null, updateSamplerVoiceParams: vi.fn(),
    };
    const isSongModeActiveRef = ref(songMode);
    const { result } = renderHook(() => useStepHandler({
        audioEngine: engine, tempo: CLICK_BPM, currentStepRef: ref(-1), sequencerRef: ref(null), patternRef: ref(pattern),
        lastFreqRef: ref({}), lastSamplerMidiRef: ref({}), lastSamplerFormantRef: ref({}),
        synthARef: ref({ waveform: 'sawtooth' }), synthBRef: ref({ waveform: 'sawtooth' }), bass2Ref: ref({ waveform: '303-saw' }),
        kickRef: ref({}), snareRef: ref({}), closedHatRef: ref({}), openHatRef: ref({}), currentScaleRef: ref(null),
        samplerRef: ref(Array.from({ length: 8 }, () => ({}))), samplerVoiceParamsRef: ref({}), activeSamplerBankRef: ref(0),
        isSongModeActiveRef, arrangementRef: ref(arrangement), songMeasureRef: ref(0), isFirstStepRef: ref(true),
        trackStorageRef: ref(Object.fromEntries(Object.entries(pattern).map(([key, seq]) => [key, [seq]]))),
        setCurrentSongMeasure: vi.fn(),
    } as unknown as Parameters<typeof useStepHandler>[0]));
    return { engine, pcfEffect, isSongModeActiveRef, step: (abs: number, time = expected[abs]) => result.current.onStep(abs % 32, time, abs) };
}

beforeEach(() => {
    vi.useFakeTimers();
    transportMixStore.setTempo(CLICK_BPM);
    tempoMapStore.set(CLICK_TEMPO_MAP);
});
afterEach(() => {
    tempoMapStore.set(null);
    playingTempo.set(null);
    disposeLivePcfInserts();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

it('gives every note the length the map does, over a change and a ramp too', () => {
    const { engine, step } = setup(true);
    const heard: number[] = [];
    for (let abs = 0; abs < 224; abs++) {
        step(abs);
        heard.push(playingTempo.get());
    }
    const played = engine.playSynth.mock.calls as unknown as Array<[unknown, unknown, number, number, number]>;
    expect(played).toHaveLength(28);
    played.forEach(([, , time, length, stepTime], i) => {
        expect(time).toBe(expected[i * 8]);
        expect(length * stepTime).toBeCloseTo(expected[i * 8 + 8] - expected[i * 8], 9);
    });
    const drumStepTime = (engine.playDrum.mock.calls as unknown[][])[8 + 2][4];
    expect(drumStepTime).toBeCloseTo(60 / 90 / 4, 9);
    // Synced gates and LFOs of the sampler read the tempo here.
    expect([heard[0], heard[63], heard[64], heard[127], heard[160], heard[192]]).toEqual([120, 120, 90, 90, 105, 120]);
});

it('sends the PCF pattern its steps while the map runs, and hands it back after', () => {
    const { pcfEffect, isSongModeActiveRef, step } = setup(true);
    for (let abs = 0; abs < 6; abs++) step(abs);
    expect(pcfEffect.setExternalSteps.mock.calls).toEqual([[true]]);
    const sent = pcfEffect.setPatternStep.mock.calls as [number, number][];
    expect(sent.map(([n]) => n)).toEqual([0, 1, 2, 3, 4, 5]);
    sent.forEach(([n, at]) => expect(at).toBeCloseTo(expected[n], 9));
    isSongModeActiveRef.current = false;
    step(6, 0.75);
    expect(pcfEffect.setExternalSteps).toHaveBeenLastCalledWith(false);
    expect(pcfEffect.setTransport).toHaveBeenLastCalledWith(true, CLICK_BPM, 6);
});

describe('without tempo events', () => {
    it('plays a pattern, and a song, at the transport tempo as before', () => {
        for (const [songMode, map] of [[false, CLICK_TEMPO_MAP], [true, null]] as const) {
            tempoMapStore.set(map);
            const { engine, pcfEffect, step } = setup(songMode);
            const click = vi.spyOn(metronome, 'onStep');
            for (let abs = 0; abs < 128; abs++) step(abs, abs * 0.125);
            for (const [, , , , stepTime] of engine.playSynth.mock.calls) expect(stepTime).toBe(60 / CLICK_BPM / 4);
            expect(pcfEffect.setExternalSteps).not.toHaveBeenCalled();
            expect(click.mock.calls.every(([, , , song]) => song === undefined)).toBe(true);
            click.mockRestore();
        }
    });

    it('clicks on the bars of a song whose meter changes', () => {
        tempoMapStore.set({ tempo: [], meter: [{ id: 'm', bar: 1, numerator: 3, denominator: 4 }] });
        const { step } = setup(true);
        const click = vi.spyOn(metronome, 'onStep');
        step(0, 0);
        const song = click.mock.calls[0][3]!;
        expect(song.stepSeconds).toBeUndefined();
        expect(song.gridAt(16 + 12)).toMatchObject({ startStep: 28, stepsPerBar: 12 });
    });
});
