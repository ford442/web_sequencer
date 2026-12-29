import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLASSIC_ELECTRIBE_GRAPH, CLASSIC_ELECTRIBE_WITHOUT_STRIPS } from '../../graph/defaultElectribeGraph';
import { PatchController } from '../../graph/patchController';
import { buildPreset } from '../../graph/presets';
import type { AudioGraphConfig, CompiledAudioGraph } from '../../graph/types';
import { mixerStore, setMixerStrip } from '../../../stores/mixerStore';
import { transportMixStore } from '../../../stores/transportMixStore';
import { MixerHost, STRIP_SETTLE_MS, liveStripProvider } from '../MixerHost';
import { NEUTRAL_MIXER, withStrip } from '../model';
import { fakeAudioContext, paramOf, wires, type FakeNode } from './fakeAudioGraph';

function boot(config: AudioGraphConfig = CLASSIC_ELECTRIBE_GRAPH) {
    const { context, created } = fakeAudioContext();
    const controller = new PatchController(config);
    const graph = controller.compile(context, {
        createReverbImpulse: () => ({}) as AudioBuffer,
        createChannelStrip: liveStripProvider,
    });
    const onEntry = vi.fn();
    const host = new MixerHost(controller, graph, onEntry);
    hosts.push(host);
    const node = (id: string) => graph.nodes.get(id) as unknown as FakeNode;
    const strip = (id: string) => graph.ports.get(id)?.strip;
    return { context, created, controller, graph, host, onEntry, node, strip };
}

const hosts: MixerHost[] = [];

/** Whether audio from `from` reaches `to` through anonymous nodes. */
function flows(from: FakeNode, to: FakeNode): boolean {
    const seen = new Set<FakeNode>();
    const queue = [from];
    for (let node = queue.pop(); node; node = queue.pop()) {
        for (const out of node.outs) {
            if (out === to) return true;
            if (!seen.has(out)) {
                seen.add(out);
                queue.push(out);
            }
        }
    }
    return false;
}

const absent = (graph: CompiledAudioGraph) => [...graph.absentStrips].sort();

beforeEach(() => mixerStore.reset());
afterEach(() => {
    hosts.splice(0).forEach((host) => host.dispose());
    mixerStore.reset();
    transportMixStore.setReverbType('plate');
});

describe('a neutral mixer', () => {
    it('adds no node and no connection to the audio graph', () => {
        const mixed = boot();
        const plain = boot(CLASSIC_ELECTRIBE_WITHOUT_STRIPS);
        expect(mixed.created.map((n) => n.kind).sort()).toEqual(plain.created.map((n) => n.kind).sort());
        const cables = (log: CompiledAudioGraph['connectionLog']) => log.map((c) => `${c.from}->${c.to}`).sort();
        // `PatchController.compile` upgrades a patch without strips, so read its log against the raw compile's shape.
        expect(cables(mixed.graph.connectionLog)).toEqual(cables(plain.graph.connectionLog));
        expect(wires(mixed.created).size).toBe(wires(plain.created).size);
        expect(absent(mixed.graph)).toHaveLength(17);
        expect(mixed.onEntry).not.toHaveBeenCalled();
    });

    it('stays out for mute and solo, which act on the notes', () => {
        const { graph, created } = boot();
        const before = created.length;
        setMixerStrip('partA', { mute: true });
        setMixerStrip('kick', { solo: true });
        expect(created).toHaveLength(before);
        expect(absent(graph)).toHaveLength(17);
    });
});

describe('the first edit of a channel', () => {
    it('puts its strip on the cable, and only its strip', () => {
        const { graph, node, strip } = boot();
        expect(node('synthABus').outs.has(node('masterSaturation'))).toBe(true);
        setMixerStrip('partA', { gainDb: -6 });

        const a = strip('mixPartA')!;
        expect(node('synthABus').outs.has(node('masterSaturation'))).toBe(false);
        expect(node('synthABus').outs.has(a.input as unknown as FakeNode)).toBe(true);
        expect(node('lead303Pan').outs.has(a.input as unknown as FakeNode)).toBe(true);
        expect((a.output as unknown as FakeNode).outs.has(node('masterSaturation'))).toBe(true);
        expect(absent(graph)).toHaveLength(16);
        expect(node('synthBBus').outs.has(node('masterSaturation'))).toBe(true);
    });

    it('builds the EQ and the sends only when they are used', () => {
        const { created, node, strip } = boot();
        const count = (kind: string) => created.filter((n) => n.kind === kind).length;
        const biquads = count('biquad');
        setMixerStrip('partB', { pan: 0.25 });
        expect(count('biquad')).toBe(biquads);
        const input = strip('mixPartB')!.input as unknown as FakeNode;
        expect(flows(input, node('reverbPlate'))).toBe(false);

        setMixerStrip('partB', { eq: { lowGain: 6 } });
        expect(count('biquad')).toBe(biquads + 4);
        setMixerStrip('partB', { reverbSend: 0.5 });
        expect(flows(input, node('reverbPlate'))).toBe(true);
        expect(flows(input, node('masterSaturation'))).toBe(true);
    });

    it('covers both paths of the sampler and hands its input to the one-shots', () => {
        const { onEntry, strip } = boot();
        setMixerStrip('sampler', { gainDb: 3 });
        expect(strip('mixSampler')).toBeDefined();
        expect(strip('mixSamplerDry')).toBeDefined();
        expect(onEntry.mock.calls).toEqual([['sampler', strip('mixSampler')!.input]]);
    });

    it('hands a drum its own strip input, once', () => {
        const { onEntry, strip, node } = boot();
        setMixerStrip('kick', { eq: { lowGain: 4 } });
        setMixerStrip('kick', { eq: { lowGain: 5 } });
        expect(onEntry.mock.calls).toEqual([['kick', strip('mixKick')!.input]]);
        expect(strip('mixClosedHat')).toBeUndefined();
        expect(flows(strip('mixKick')!.input as unknown as FakeNode, node('masterGain'))).toBe(true);
    });

    it('is not needed when the song already has the setting at start', () => {
        mixerStore.set(withStrip(NEUTRAL_MIXER, 'snare', { gainDb: -3 }));
        const { graph, onEntry, strip } = boot();
        expect(graph.absentStrips.has('mixSnare')).toBe(false);
        expect(onEntry).toHaveBeenCalledWith('snare', strip('mixSnare')!.input);
    });
});

describe('a channel edited back to neutral', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const settle = () => vi.advanceTimersByTime(STRIP_SETTLE_MS);

    it('leaves the graph as it was, once its values have settled', () => {
        const { created, controller, graph, node, strip } = boot();
        // The strip's own nodes keep their wires to each other; the patch's have to be the same.
        const patch = created.length;
        const before = wires(created.slice(0, patch));
        setMixerStrip('partA', { gainDb: -6, eq: { lowGain: 6 }, reverbSend: 0.4 });
        const { output } = strip('mixPartA')!;
        setMixerStrip('partA', NEUTRAL_MIXER.partA);
        expect(strip('mixPartA')).toBeDefined();
        settle();
        expect(absent(graph)).toHaveLength(17);
        expect(wires(created.slice(0, patch))).toEqual(before);
        expect(flows(output as unknown as FakeNode, node('masterSaturation'))).toBe(false);
        expect(flows(output as unknown as FakeNode, node('reverbPlate'))).toBe(false);
        expect(controller.needsRebuild()).toBe(false);
    });

    it('comes in again on the next edit, and stays while it is used', () => {
        const { node, strip } = boot();
        for (const gainDb of [-6, 0, -3]) {
            setMixerStrip('partA', { gainDb });
            vi.advanceTimersByTime(STRIP_SETTLE_MS - 1);
        }
        const first = strip('mixPartA');
        settle();
        expect(strip('mixPartA')).toBe(first);
        setMixerStrip('partA', { gainDb: 0 });
        settle();
        expect(strip('mixPartA')).toBeUndefined();
        setMixerStrip('partA', { gainDb: -3 });
        expect(node('synthABus').outs.has(strip('mixPartA')!.input as unknown as FakeNode)).toBe(true);
        expect(node('synthABus').outs.has(node('masterSaturation'))).toBe(false);
    });

    it('takes back the input it gave a drum, and lets what is playing into it ring out', () => {
        const { node, onEntry, strip } = boot();
        setMixerStrip('kick', { gainDb: 3 });
        const input = strip('mixKick')!.input as unknown as FakeNode;
        setMixerStrip('kick', { gainDb: 0 });
        settle();
        expect(onEntry.mock.calls).toEqual([['kick', input], ['kick', null]]);
        expect(flows(input, node('masterGain'))).toBe(true);
        setMixerStrip('kick', { gainDb: 3 });
        expect(onEntry).toHaveBeenLastCalledWith('kick', strip('mixKick')!.input);
    });

    it('stays while a lane holds it, and while the user\'s cabling needs it', () => {
        const { controller, host, strip } = boot();
        setMixerStrip('partA', { gainDb: -6 });
        host.automate('partA', 'pan', 0.5, 0);
        setMixerStrip('partA', { gainDb: 0 });
        settle();
        expect(strip('mixPartA')).toBeDefined();
        host.release();
        settle();
        expect(strip('mixPartA')).toBeUndefined();

        controller.connect('synthBBus', 'masterSaturation');
        setMixerStrip('partB', { gainDb: -6 });
        setMixerStrip('partB', { gainDb: 0 });
        settle();
        expect(strip('mixPartB')).toBeDefined();
    });

    it('is not taken out when only lanes brought it in', () => {
        const { host, strip } = boot();
        host.automate('partA', 'gainDb', -6, 0);
        host.release();
        settle();
        expect(strip('mixPartA')).toBeDefined();
    });
});

describe('sends', () => {
    it('follow the reverb switch', () => {
        const { node, strip } = boot();
        setMixerStrip('partA', { reverbSend: 0.5 });
        const input = strip('mixPartA')!.input as unknown as FakeNode;
        transportMixStore.setReverbType('hall');
        expect(flows(input, node('reverbHall'))).toBe(true);
        expect(flows(input, node('reverbPlate'))).toBe(false);
    });

    it('are cut while a cable would feed the reverb back into the strip', () => {
        const { controller, node, strip } = boot();
        setMixerStrip('partA', { reverbSend: 0.5, delaySend: 0.5 });
        const input = strip('mixPartA')!.input as unknown as FakeNode;
        expect(controller.connect('reverbPlate', 'synthABus').ok).toBe(true);
        expect(flows(input, node('reverbPlate'))).toBe(false);
        expect(flows(input, node('delay'))).toBe(true);
        controller.disconnect('reverbPlate', 'synthABus');
        expect(flows(input, node('reverbPlate'))).toBe(true);
    });
});

describe('patch edits next to a strip that is left out', () => {
    it('bring it in when its own cable is cut', () => {
        const { controller, node, strip } = boot();
        expect(controller.disconnect('mixPartA', 'masterSaturation').ok).toBe(true);
        expect(strip('mixPartA')).toBeDefined();
        expect(controller.needsRebuild()).toBe(false);
        expect(flows(node('synthABus'), node('masterSaturation'))).toBe(false);
        expect(flows(node('synthBBus'), node('masterSaturation'))).toBe(true);
    });

    it('leave it out when they do not involve it', () => {
        const { controller, graph, node } = boot();
        controller.connect('synthABus', 'reverbHall', 0.4);
        expect(graph.absentStrips.has('mixPartA')).toBe(true);
        expect(flows(node('synthABus'), node('reverbHall'))).toBe(true);
    });

    it('bring it in when a second path to the same place would otherwise be lost', () => {
        const { controller, graph, node } = boot();
        // Web Audio keeps one connection per pair: without the strip these two are the same one.
        controller.connect('synthABus', 'masterSaturation');
        expect(graph.absentStrips.has('mixPartA')).toBe(false);
        expect(node('synthABus').outs.has(node('masterSaturation'))).toBe(true);
    });
});

describe('automation', () => {
    it('brings the strip in, drives it, and gives it back on stop', () => {
        const { host, strip } = boot();
        host.automate('partA', 'gainDb', -60, 1);
        const fader = [...(strip('mixPartA')!.input as unknown as FakeNode).outs][0];
        expect(paramOf(fader, 'gain').calls.at(-1)).toEqual(['target', 0, 1]);
        // The lane has the fader: an edit waits for the stop.
        setMixerStrip('partA', { gainDb: 6 });
        expect(paramOf(fader, 'gain').value).toBe(0);
        host.release();
        expect(paramOf(fader, 'gain').value).toBeCloseTo(10 ** (6 / 20), 6);
    });
});

describe('presets', () => {
    it.each(['dual-303-sidechain', 'vocal-workstation'])('%s sounds the same with a neutral mixer', (id) => {
        const { graph, node } = boot(buildPreset(id));
        expect([...graph.ports.values()].every((port) => !port.strip)).toBe(true);
        expect(flows(node('samplerBus'), node('masterSaturation'))).toBe(true);
    });

    it('the vocal preset keeps its sampler routing when the channel is edited', () => {
        const { graph, node, strip } = boot(buildPreset('vocal-workstation'));
        setMixerStrip('sampler', { gainDb: -3 });
        const own = strip('mixSampler~samplerBus')!;
        expect(node('samplerBus').outs.has(own.input as unknown as FakeNode)).toBe(true);
        expect((own.output as unknown as FakeNode).outs.has(node('vocalCompressor'))).toBe(true);
        expect((own.output as unknown as FakeNode).outs.has(node('masterSaturation'))).toBe(false);
        expect(graph.absentStrips.has('mixSampler')).toBe(false);
    });
});

describe('a modulator on a strip', () => {
    it('taps a channel after its fader, and the strip leaves again once nobody listens', () => {
        vi.useFakeTimers();
        const { graph, host, strip } = boot();
        const [one, two] = [host.tap('kick')!, host.tap('kick')!];
        const id = [...graph.ports.keys()].find((key) => /kick/i.test(key) && strip(key))!;
        const taps = () => [...(strip(id)!.output as unknown as FakeNode).outs].filter((node) => node.kind === 'analyser').length;
        expect(taps()).toBe(2);
        one.release();
        vi.advanceTimersByTime(STRIP_SETTLE_MS * 3);
        expect(taps()).toBe(1);
        two.release();
        vi.advanceTimersByTime(STRIP_SETTLE_MS * 3);
        expect(absent(graph)).toHaveLength(17);
        vi.useRealTimers();
    });

    it('goes back to the song\'s own setting at the time the modulator lets go', () => {
        const { host, strip } = boot();
        setMixerStrip('partA', { gainDb: -6 });
        host.automate('partA', 'gainDb', -20, 1);
        expect(strip('mixPartA')!.isAutomated).toBe(true);
        host.releaseParam('partA', 'gainDb', 2);
        expect(strip('mixPartA')!.isAutomated).toBe(false);
    });
});
