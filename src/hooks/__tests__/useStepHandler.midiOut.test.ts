/**
 * MIDI note output through the real step handler (#1798): with a mock port,
 * the notes sent are the notes the internal engine was asked to play, at the
 * same times, with swing, ratchets, chords, slides, mutes, microtiming and
 * retrigger.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useStepHandler } from '../useStepHandler';
import type { AudioEngine, Note, PartSequence, Pattern } from '../../types';
import type { TrackKey } from '../../constants/appDefaults';
import { TRACK_KEYS } from '../../constants';
import { createArrangement } from '@/arrangement/model';
import { clearLiveNoteFxCache } from '@/sequencer/noteFx/runtime';
import { defaultNoteFxChain } from '@/sequencer/noteFx/types';
import { noteFxStore } from '@/stores/noteFxStore';
import { trackMuteSoloStore } from '@/stores/trackMuteSoloStore';
import { automationStore } from '@/stores/automationStore';
import { midiOutStore } from '@/stores/midiOutStore';
import { midiPortManager } from '@/midi/MidiPortManager';
import { midiNoteOut } from '@/midi/noteOut';
import { transportClockController } from '@/midi/clock/TransportClockController';
import { noteToMidi } from '@/utils/musicTheory';

const TEMPO = 120;
const STEP = 60 / TEMPO / 4;
const SWING = 0.3 * STEP;
/** The clock posts a step this long before it sounds. */
const LOOKAHEAD = 0.04;

const ref = <T,>(current: T) => ({ current });

function seq(notes: Record<number, Note>): PartSequence {
    return { steps: Array.from({ length: 32 }, (_, i) => notes[i] ?? null) };
}

function pattern(): Pattern {
    return {
        partA: seq({
            0: { note: 'C4', velocity: 1, length: 1, chord: ['E4', 'G4'] },
            1: { note: 'D4', velocity: 0.5, length: 1, microtiming: 0.25 },
            2: { note: 'F4', velocity: 0.5, length: 1, retrigger: 3 },
        }),
        partB: seq({ 0: { note: 'C3', velocity: 0.8, length: 2 }, 3: { note: 'G3', velocity: 0.8, length: 1 } }),
        bass2: seq({ 0: { note: 'C2', velocity: 0.6, length: 1 }, 1: { note: 'C3', velocity: 1, length: 1, slide: true } }),
        kick: seq({ 0: { note: 'C3', velocity: 1, length: 1 }, 2: { note: 'C3', velocity: 1, length: 1 } }),
        snare: seq({ 1: { note: 'C3', velocity: 1, length: 1 } }),
        closedHat: seq({ 0: { note: 'C3', velocity: 1, length: 1 }, 1: { note: 'C3', velocity: 1, length: 1 } }),
        openHat: seq({ 1: { note: 'C3', velocity: 1, length: 1 } }),
        sampler: Array.from({ length: 8 }, (_, i) => (i === 0 ? seq({ 0: { note: 'A4', velocity: 1, length: 1 }, 3: { note: 'B4', velocity: 1, length: 1 } }) : seq({}))),
    } as unknown as Pattern;
}

interface Asked {
    track: TrackKey;
    note: number;
    /** ms */
    on: number;
    off: number | null;
}

function setup(p: Pattern = pattern()) {
    const asked: Asked[] = [];
    const context = {
        get currentTime() { return performance.now() / 1000; },
        sampleRate: 48000,
        state: 'running',
    };
    /** The engine's rule for microtiming and retrigger (createPlaySynth / createPlaySamplerVoice). */
    const record = (track: TrackKey, notes: string | string[], time: number, length = 1, micro = 0, retrigger = 1) => {
        const count = Math.max(1, Math.floor(retrigger));
        const sub = (length * STEP) / count;
        for (let i = 0; i < count; i++) {
            const on = (time + micro * STEP + i * sub) * 1000;
            for (const name of Array.isArray(notes) ? notes : [notes]) asked.push({ track, note: noteToMidi(name)!, on, off: on + sub * 1000 });
        }
    };
    const DRUM_NOTES = { kick: 36, snare: 38, closedHat: 42, openHat: 46 };
    const engine = {
        context,
        playSynth: vi.fn((...[, notes, time, length, , , track, , noteParams]: Parameters<AudioEngine['playSynth']>) =>
            record(track!, notes, time, length, noteParams?.microtiming, noteParams?.retrigger)),
        playDrum: vi.fn((sound: keyof typeof DRUM_NOTES, _params: unknown, time: number) => {
            asked.push({ track: sound, note: DRUM_NOTES[sound], on: time * 1000, off: null });
        }),
        playSampler: vi.fn((_params: unknown, notes: string | string[], time: number, length: number, _st: number, step?: Note) =>
            record('sampler', notes, time, length, step?.microtiming, step?.retrigger)),
        stopTrackNotes: vi.fn(),
        open303Engine: null,
        updateSamplerVoiceParams: vi.fn(),
    };
    const options = {
        audioEngine: engine as never,
        tempo: TEMPO,
        onParamChange: undefined,
        currentStepRef: ref(-1),
        sequencerRef: ref(null),
        patternRef: ref(p),
        lastFreqRef: ref({} as Record<string, number>),
        lastSamplerMidiRef: ref({} as Record<number, number>),
        lastSamplerFormantRef: ref({} as Record<number, number>),
        synthARef: ref({ waveform: 'sawtooth' } as never),
        synthBRef: ref({ waveform: 'sawtooth' } as never),
        bass2Ref: ref({ waveform: '303-saw', cutoff: 800, resonance: 8, decay: 0.3, volume: 0.8 } as never),
        kickRef: ref({}), snareRef: ref({}), closedHatRef: ref({}), openHatRef: ref({}),
        currentScaleRef: ref(null),
        samplerRef: ref(Array.from({ length: 8 }, () => ({})) as never),
        samplerVoiceParamsRef: ref({ formantShift: 0, lockToSequencer: false } as never),
        activeSamplerBankRef: ref(0),
        sliceHighlightRef: ref(null),
        isSongModeActiveRef: ref(false),
        arrangementRef: ref(createArrangement(32)),
        songMeasureRef: ref(0),
        isFirstStepRef: ref(true),
        trackStorageRef: ref({}),
        setCurrentSongMeasure: vi.fn(),
    } as unknown as Parameters<typeof useStepHandler>[0];
    const { result } = renderHook(() => useStepHandler(options));

    /** Run `count` steps as the clock would, swung, then let everything ring out. */
    const play = (count: number, between?: (step: number) => void) => {
        const start = context.currentTime + 0.1;
        for (let step = 0; step < count; step++) {
            const time = start + step * STEP + (step % 2) * SWING;
            vi.advanceTimersByTime((time - LOOKAHEAD - context.currentTime) * 1000);
            result.current.onStep(step, time);
            between?.(step);
        }
        vi.advanceTimersByTime(5000);
    };
    return { asked, engine, play };
}

// --- the port --------------------------------------------------------------

interface Sent { port: string; data: number[]; at: number }
let sent: Sent[] = [];

/** Note-ons on the wire, each with the time of the note-off that ends it. */
function received(port: string) {
    const messages = sent
        .map((m, seqNo) => ({ ...m, seqNo }))
        .filter((m) => m.port === port)
        .sort((a, b) => a.at - b.at || a.seqNo - b.seqNo);
    const notes: { channel: number; note: number; velocity: number; on: number; off: number }[] = [];
    for (const { data, at } of messages) {
        const kind = data[0] & 0xf0;
        const channel = (data[0] & 0x0f) + 1;
        if (kind === 0x90) notes.push({ channel, note: data[1], velocity: data[2], on: at, off: NaN });
        if (kind === 0x80) {
            const open = notes.find((n) => n.channel === channel && n.note === data[1] && Number.isNaN(n.off));
            if (open) open.off = at;
        }
    }
    return notes;
}

const CHANNELS: Record<TrackKey, number> = {
    partA: 1, partB: 2, bass2: 3, sampler: 4, kick: 10, snare: 10, closedHat: 10, openHat: 10,
};
const key = (n: { channel: number; note: number; on: number }) => `${n.channel}:${n.note}:${Math.round(n.on)}`;

async function route(destination: 'midi' | 'both', port = 'Mock') {
    for (const track of TRACK_KEYS) midiOutStore.setRoute(track, { destination, port });
    await midiOutStore.connect();
}

describe('useStepHandler MIDI out', () => {
    beforeEach(async () => {
        vi.useFakeTimers();
        vi.advanceTimersByTime(1000);
        vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { requestMIDIAccess: vi.fn() }));
        localStorage.clear();
        sent = [];
        vi.spyOn(midiPortManager, 'ensureAccess').mockResolvedValue({} as MIDIAccess);
        vi.spyOn(midiPortManager, 'getConnectedOutputs').mockReturnValue([{ id: '1', name: 'Mock' }, { id: '2', name: 'Other' }]);
        vi.spyOn(midiPortManager, 'sendTo').mockImplementation((id, data, at) => {
            sent.push({ port: id === '1' ? 'Mock' : 'Other', data: [...data], at: Math.max(performance.now(), at ?? 0) });
            return true;
        });
        midiOutStore.reset();
        noteFxStore.reset();
        clearLiveNoteFxCache();
        trackMuteSoloStore.reset();
        automationStore.reset();
        await route('both');
    });
    afterEach(() => {
        midiNoteOut.stopAll();
        localStorage.clear();
        midiOutStore.reset();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    const expectSameAsAsked = (asked: Asked[]) => {
        const wire = received('Mock');
        const want = asked.map((a) => ({ channel: CHANNELS[a.track], note: a.note, on: a.on, off: a.off }));
        expect(wire.map(key).sort()).toEqual(want.map(key).sort());
        for (const a of want) {
            const got = wire.find((w) => key(w) === key(a))!;
            expect(Math.abs(got.on - a.on)).toBeLessThan(1);
            expect(got.off).toBeGreaterThan(got.on);
        }
        return { wire, want };
    };

    it('sends what the engine is asked to play: swing, chords, microtiming, retrigger, drums, sampler', () => {
        const { asked, play } = setup();
        play(4);
        expect(asked.length).toBeGreaterThan(12);
        expectSameAsAsked(asked);
    });

    it('gives notes their length, except where a slide overlaps them', () => {
        const { asked, play } = setup();
        play(4);
        const { wire, want } = expectSameAsAsked(asked);
        const slidFrom = (n: { channel: number; note: number }) => n.channel === 3 && n.note === 36;
        for (const a of want.filter((w) => w.off !== null && !slidFrom(w))) {
            expect(Math.abs(wire.find((w) => key(w) === key(a))!.off - a.off!)).toBeLessThan(1);
        }
    });

    it('overlaps the BASS 2 slide, across a swung step', () => {
        const { play } = setup();
        play(4);
        const bass = received('Mock').filter((n) => n.channel === 3);
        expect(bass.map((n) => n.note)).toEqual([36, 48]);
        expect(bass[0].off).toBeGreaterThan(bass[1].on);
        expect(bass[1].velocity).toBe(127);
    });

    it('sends ratchets as the note FX play them', () => {
        noteFxStore.setChain('partB', { ...defaultNoteFxChain(), ratchet: { enabled: true, count: 3, decay: 0.8, gate: 0.5 } });
        const { asked, play } = setup();
        play(4);
        expect(asked.filter((a) => a.track === 'partB')).toHaveLength(6);
        expectSameAsAsked(asked);
    });

    it('sends nothing for muted tracks', () => {
        trackMuteSoloStore.toggleMute('partA');
        trackMuteSoloStore.toggleMute('kick');
        const { asked, play } = setup();
        play(4);
        expectSameAsAsked(asked);
        expect(received('Mock').some((n) => n.channel === 1 || n.note === 36 && n.channel === 10)).toBe(false);
    });

    it('releases a track muted while it sounds', () => {
        const { play } = setup(pattern());
        play(2, (step) => { if (step === 0) trackMuteSoloStore.toggleMute('partB'); });
        const notes = received('Mock').filter((n) => n.channel === 2);
        expect(notes).toHaveLength(1);
        expect(notes[0].off - notes[0].on).toBeLessThan(5);
    });

    it('does not ask the engine for a MIDI-only track', async () => {
        await route('midi');
        const { engine, play } = setup();
        play(4);
        expect(engine.playSynth).not.toHaveBeenCalled();
        expect(engine.playDrum).not.toHaveBeenCalled();
        expect(engine.playSampler).not.toHaveBeenCalled();
        expect(received('Mock').length).toBeGreaterThan(12);
    });

    it('ends every note when the transport stops', () => {
        const { play } = setup();
        play(1, () => transportClockController.stop());
        const wire = received('Mock');
        expect(wire.length).toBeGreaterThan(0);
        expect(wire.every((n) => n.off > n.on && n.off - n.on < 2)).toBe(true);
        expect(sent.some((m) => m.data[1] === 123)).toBe(true);
    });

    it('sends a mapped automation lane as a CC, at the step\'s time and on change', () => {
        midiOutStore.setRoute('bass2', { ccs: [{ param: 'filterCutoff', cc: 74 }] });
        automationStore.addLane({
            id: 'lane', target: 'bass2', parameter: 'filterCutoff', name: 'Cutoff', interpolation: 'step',
            source: 'manual', scope: 'song', enabled: true,
            points: [{ step: 0, value: 0.5 }, { step: 2, value: 1 }],
        });
        const { play } = setup();
        play(4);
        expect(sent.filter((m) => (m.data[0] & 0xf0) === 0xb0 && m.data[1] === 74).map((m) => m.data[2])).toEqual([64, 127]);
    });

    it('does nothing when no track is routed to MIDI', () => {
        for (const track of TRACK_KEYS) midiOutStore.setRoute(track, { destination: 'internal' });
        const sync = vi.spyOn(midiNoteOut, 'sync');
        const playNote = vi.spyOn(midiNoteOut, 'play');
        const { play } = setup();
        play(4);
        expect(sync).not.toHaveBeenCalled();
        expect(playNote).not.toHaveBeenCalled();
    });
});
