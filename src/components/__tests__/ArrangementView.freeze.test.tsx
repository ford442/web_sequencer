/** The Freeze button of a pattern lane, from the click to the clip on the song. */
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createArrangement } from '@/arrangement/model';
import type { TrackKey } from '@/constants/appDefaults';
import { liveProject, undoHuman } from '@/collab/liveProject';
import { startLiveProject, stopLiveProject } from '@/collab/liveProjectRuntime';
import { arrangementStore } from '@/stores/songRecordStore';
import { audioTrackStore } from '@/stores/audioTrackStore';
import { useValueStore } from '@/stores/valueStore';
import type { AudioClip } from '@/types';
import type { Stem303PartReport, StemExportInput } from '@/utils/stemExportTypes';
import type { FreezeThroughPatchOptions } from '@/utils/trackFreezer';

const freezeThroughPatch = vi.hoisted(() => vi.fn<(options: FreezeThroughPatchOptions) => Promise<unknown>>());
vi.mock('@/utils/trackFreezer', () => ({ freezeThroughPatch }));

const { ArrangementView } = await import('../ArrangementView');

const SLOTS = { partA: 0, partB: 0, bass2: 0, kick: 0, snare: 0, closedHat: 0, openHat: 0, sampler: 0 } as Record<TrackKey, number>;
const STEPS = 16;
const METER = { stepCount: STEPS, timeSignature: [4, 4] as [number, number], trackLengths: {} };
const seq = (on: boolean) => ({ steps: Array.from({ length: STEPS }, () => (on ? { note: 'C2', velocity: 0.9 } : null)) });
const BASS2 = { waveform: '303-saw', cutoff: 1600, resonance: 12, decay: 0.4, accent: 0.7, envMod: 0.6, volume: 0.8, pitch: 0, model303: 'stock-open303' };

const input = (): StemExportInput => ({
    songStructure: [], arrangement: arrangementStore.getSnapshot(), trackStorage: {}, tempo: 120, stepCount: STEPS,
    currentPattern: {
        partA: seq(false), partB: seq(false), bass2: seq(true), kick: seq(false), snare: seq(false), closedHat: seq(false),
        openHat: seq(false), sampler: Array.from({ length: 8 }, () => seq(false)),
    },
    params: { synthA: {}, synthB: {}, bass2: BASS2, kick: {}, snare: {}, closedHat: {}, openHat: {}, sampler: [] },
    noteFx: {}, automationLanes: [],
}) as unknown as StemExportInput;

function answer(report: Partial<Stem303PartReport> = {}): void {
    freezeThroughPatch.mockImplementation(({ durationSeconds, sampleRate = 48000 }) => {
        const data = new Float32Array(Math.ceil(durationSeconds * sampleRate)).fill(0.25);
        return Promise.resolve({
            buffer: { length: data.length, numberOfChannels: 2, sampleRate, getChannelData: () => data },
            voices303: [{ track: 'bass2', voice: 'stock-open303', route: '303-offline', renderedBy: 'stock-open303', degraded: false, notes: [], ...report }],
            automation303: new Map(),
        });
    });
}

function View() {
    return (
        <ArrangementView
            arrangement={useValueStore(arrangementStore)}
            meter={METER}
            activeTrackSlots={SLOTS}
            isSongModeActive={false}
            onSetIsSongModeActive={vi.fn()}
            getFreezeInput={input}
            onEdit={(updater) => liveProject.edit('human', () => arrangementStore.set(updater))}
            onUndo={undoHuman}
            onRedo={vi.fn()}
            canUndo
            canRedo={false}
            onClose={vi.fn()}
        />
    );
}
const clips = () => arrangementStore.getSnapshot().clips.filter((c): c is AudioClip => c.kind === 'audio');

beforeEach(() => {
    // The setup's IndexedDB stub never answers: the media store takes its in-memory backend.
    vi.stubGlobal('indexedDB', undefined);
    freezeThroughPatch.mockReset();
    arrangementStore.set(createArrangement(64));
    audioTrackStore.reset();
    startLiveProject();
});
afterEach(() => {
    act(() => {
        stopLiveProject();
        arrangementStore.reset();
        audioTrackStore.reset();
    });
    vi.unstubAllGlobals();
});

describe('Freeze on a pattern lane', () => {
    it('renders the 303 part through freezeThroughPatch with part303 and selects the new clip; UNDO removes it', async () => {
        answer();
        render(<View />);
        expect(audioTrackStore.getSnapshot().tracks).toEqual([]);
        fireEvent.click(screen.getByRole('button', { name: 'Freeze BASS2 to audio' }));
        expect(screen.getByRole('status')).toHaveTextContent('Freezing BASS2…');
        expect(screen.getByRole('button', { name: 'Freeze KICK to audio' })).toBeDisabled();

        await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Froze BASS2 to Audio 1; mute BASS2 to hear only the clip'));
        expect(freezeThroughPatch).toHaveBeenCalledTimes(1);
        expect(freezeThroughPatch.mock.calls[0][0]).toMatchObject({
            durationSeconds: 2, masterChain: 'dry',
            part303: { track: 'bass2', params: BASS2, sequence: { steps: seq(true).steps }, noteFxActive: false, tempo: 120 },
        });
        expect(clips()).toEqual([expect.objectContaining({ track: 'audio-1', startStep: 0, lengthSteps: STEPS, offsetFrames: 0, warp: 'off' })]);
        expect(screen.getByRole('button', { name: /^Audio 1 audio clip, BASS2 \(frozen\)/ })).toHaveAttribute('aria-pressed', 'true');

        act(() => { undoHuman(); });
        expect(clips()).toEqual([]);
        expect(audioTrackStore.getSnapshot().tracks).toEqual([]);
    });

    it('shows why a part kept the generic synth', async () => {
        answer({ route: 'generic-synth', renderedBy: 'generic-synth', degraded: true, notes: ['a note FX chain is active'] });
        render(<View />);
        fireEvent.click(screen.getByRole('button', { name: 'Freeze BASS2 to audio' }));
        await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('BASS2 (stock-open303) used the generic synth: a note FX chain is active'));
        expect(clips()).toHaveLength(1);
    });

    it('says when there is nothing to freeze and adds no track', async () => {
        render(<View />);
        fireEvent.click(screen.getByRole('button', { name: 'Freeze KICK to audio' }));
        await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('KICK not frozen: KICK has no notes in this pattern'));
        expect(freezeThroughPatch).not.toHaveBeenCalled();
        expect(audioTrackStore.getSnapshot()).toEqual({ tracks: [], media: {} });
        expect(screen.getByRole('button', { name: 'Freeze KICK to audio' })).toBeEnabled();
    });
});
