/** The MIX view over the real stores, the real patch controller and the real project doc. */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addAudioTrack } from '../../../arrangement/audioTracks';
import { setClipLanes } from '../../../arrangement/model';
import { arrangementPlayhead } from '../../../arrangement/playhead';
import { CLASSIC_ELECTRIBE_GRAPH } from '../../../audio/graph/defaultElectribeGraph';
import { PatchController } from '../../../audio/graph/patchController';
import { fakeAudioContext } from '../../../audio/mixer/__tests__/fakeAudioGraph';
import { liveStripProvider, MixerHost, STRIP_SETTLE_MS } from '../../../audio/mixer/MixerHost';
import { NEUTRAL_MIXER } from '../../../audio/mixer/model';
import { mixValueToLane } from '../../../audio/mixer/mixParams';
import { liveProject, undoHuman } from '../../../collab/liveProject';
import { startLiveProject, stopLiveProject } from '../../../collab/liveProjectRuntime';
import { audioTrackStore } from '../../../stores/audioTrackStore';
import { automationStore } from '../../../stores/automationStore';
import { mixerStore } from '../../../stores/mixerStore';
import { arrangementStore } from '../../../stores/songRecordStore';
import type { Arrangement, UnifiedAutomationLane } from '../../../types';
import MixView from '../MixView';

const open = (props: Partial<Parameters<typeof MixView>[0]> = {}) =>
    render(<MixView analysers={undefined} patternIndex={0} isCompact={false} onClose={vi.fn()} {...props} />);
const slider = (name: string) => screen.getByRole<HTMLInputElement>('slider', { name });
const move = (name: string, value: number) => act(() => {
    liveProject.beginGesture();
    fireEvent.change(slider(name), { target: { value: String(value) } });
});

function reset(): void {
    mixerStore.reset();
    audioTrackStore.reset();
    arrangementStore.reset();
    automationStore.reset();
    arrangementPlayhead.publish(-1);
}

beforeEach(reset);
afterEach(() => {
    cleanup();
    stopLiveProject();
    reset();
    vi.useRealTimers();
});

const lane = (patch: Partial<UnifiedAutomationLane> = {}): UnifiedAutomationLane => ({
    id: 'fader', target: 'synthA', parameter: 'mixGain', name: 'fader', enabled: true, scope: 'song',
    source: 'recorded', interpolation: 'step', points: [{ step: 0, value: 0.5 }], ...patch,
});
const play = (value: number, step = 4) => act(() => {
    automationStore.setPlaybackStep(step);
    automationStore.setLiveValues({ 'synthA:mixGain': value });
    automationStore.setShowHardwareAutomation(!automationStore.getState().showHardwareAutomation); // notify now, not next frame
});

describe('the strips', () => {
    it('has a named group and named sliders for every channel', () => {
        open();
        expect(screen.getAllByRole('group')).toHaveLength(16);
        const kick = within(screen.getByRole('group', { name: 'Kick' }));
        expect(kick.getAllByRole('slider')).toHaveLength(14);
        expect(slider('Kick low shelf frequency')).toHaveAttribute('aria-valuetext', '100 Hz');
        for (const control of screen.getAllByRole('slider')) expect(control).toHaveAccessibleName();
    });

    it('writes the strip in its own units, and Enter or a double click is neutral again', () => {
        open();
        move('Synth A fader', -6);
        move('Synth A low shelf gain', 6);
        move('Synth A reverb send', 0.4);
        move('Synth A low shelf frequency', 1 / 3);
        const { partA } = mixerStore.getSnapshot();
        expect(partA).toMatchObject({ gainDb: -6, reverbSend: 0.4, eq: { lowGain: 6, lowFreq: 200 } });
        fireEvent.keyDown(slider('Synth A fader'), { key: 'Enter' });
        fireEvent.keyDown(slider('Synth A low shelf frequency'), { key: 'Enter' });
        fireEvent.doubleClick(slider('Synth A low shelf gain'));
        fireEvent.doubleClick(slider('Synth A reverb send'));
        expect(mixerStore.getSnapshot().partA).toEqual(NEUTRAL_MIXER.partA);
    });

    it('edits an audio track\'s fader and pan on the track, its EQ and sends on the strip', () => {
        audioTrackStore.set((prev) => addAudioTrack(prev).state);
        open();
        move('Audio 1 fader', -3);
        move('Audio 1 pan', 0.5);
        move('Audio 1 delay send', 0.2);
        expect(audioTrackStore.getSnapshot().tracks[0]).toMatchObject({ gainDb: -3, pan: 0.5 });
        expect(mixerStore.getSnapshot()['audio-1']).toMatchObject({ gainDb: 0, pan: 0, delaySend: 0.2 });
        expect(slider('Audio 2 fader')).toBeDisabled();
    });

    it('shares one solo mask between pattern and audio tracks', () => {
        audioTrackStore.set((prev) => addAudioTrack(prev).state);
        open();
        fireEvent.click(screen.getByRole('button', { name: 'Solo Audio 1' }));
        expect(within(screen.getByRole('group', { name: 'Kick' })).getByText('SILENT')).toBeInTheDocument();
        expect(within(screen.getByRole('group', { name: 'Audio 1' })).queryByText('SILENT')).toBeNull();
    });
});

describe('the audio graph', () => {
    it('is untouched by opening the view, gets a strip on the first edit, and loses it on undo', () => {
        vi.useFakeTimers();
        const controller = new PatchController(CLASSIC_ELECTRIBE_GRAPH);
        const { context, created } = fakeAudioContext();
        const graph = controller.compile(context, {
            createReverbImpulse: () => ({}) as AudioBuffer,
            createChannelStrip: liveStripProvider,
        });
        const host = new MixerHost(controller, graph, () => {});
        try {
            startLiveProject();
            const nodes = created.length;
            open();
            expect(created).toHaveLength(nodes);
            expect(graph.absentStrips.size).toBe(17);

            move('Synth A fader', -6);
            expect(graph.absentStrips.has('mixPartA')).toBe(false);
            expect(liveProject.getSnapshot().entries.map((step) => step.label)).toEqual(['Synth A: Fader 0 dB → -6 dB']);

            act(() => undoHuman());
            expect(slider('Synth A fader')).toHaveValue('0');
            act(() => { vi.advanceTimersByTime(STRIP_SETTLE_MS); });
            expect(graph.absentStrips.size).toBe(17);
        } finally {
            host.dispose();
        }
    });
});

describe('while a lane holds the fader', () => {
    it('shows the lane and edits the lane, and the song\'s value returns on stop', () => {
        automationStore.addLane(lane());
        open();
        expect(slider('Synth A fader')).toHaveValue('0'); // stopped: the song's own
        play(0.5);
        expect(slider('Synth A fader (automated)')).toHaveValue('-27');

        move('Synth A fader (automated)', -6);
        expect(slider('Synth A fader (automated)')).toHaveValue('-6');
        expect(mixerStore.getSnapshot()).toBe(NEUTRAL_MIXER);
        expect(automationStore.getState().lanes[0].points).toEqual([
            { step: 0, value: 0.5 }, { step: 4, value: mixValueToLane('mixGain', -6) },
        ]);

        act(() => automationStore.clearLiveValues());
        expect(slider('Synth A fader')).toHaveValue('0');
    });

    it('leaves a lane of another pattern alone', () => {
        automationStore.addLane(lane({ scope: 'pattern', patternIndex: 3 }));
        open({ patternIndex: 0 });
        play(0.5);
        move('Synth A fader', -6);
        expect(mixerStore.getSnapshot().partA.gainDb).toBe(-6);
        expect(automationStore.getState().lanes[0].points).toHaveLength(1);
    });

    it('edits the sounding clip\'s own lane at the clip\'s own step, ahead of a song lane', () => {
        const clip = { id: 'c', track: 'partA' as const, patternSlot: 0, startStep: 16, lengthSteps: 16, offsetSteps: 0, loop: true };
        const arrangement: Arrangement = { ...arrangementStore.getSnapshot(), clips: [clip] };
        arrangementStore.set(setClipLanes(arrangement, 'c', [lane({ id: 'own' })]));
        automationStore.addLane(lane());
        open();
        arrangementPlayhead.publish(20);
        play(0.5, 4);
        move('Synth A fader (automated)', 0);
        const own = arrangementStore.getSnapshot().clips[0] as { lanes?: UnifiedAutomationLane[] };
        expect(own.lanes?.[0].points.map((p) => p.step)).toEqual([0, 4]);
        expect(automationStore.getState().lanes[0].points).toHaveLength(1);
    });
});

it('gives every control a 44 px target in compact layout', () => {
    open({ isCompact: true });
    for (const control of screen.getAllByRole('slider')) expect(control.className).toMatch(/\bh-11\b|\bw-11 h-44\b/);
    for (const control of screen.getAllByRole('button')) expect(control.className).toMatch(/\bw-11 h-11\b|\bmin-h-11 min-w-11\b/);
});
