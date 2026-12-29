/**
 * Browser side of tests/mixer-parity.spec.ts: the mixer (#1796) in a real Web
 * Audio engine. Bundled by the spec and called through `window.mixerParity`.
 *
 * "Live" is the running app's own path (`PatchController` + `MixerHost`), on an
 * OfflineAudioContext so the samples can be read back.
 */

import { compileAudioGraph } from '../../src/audio/graph/compileGraph';
import { CLASSIC_ELECTRIBE_GRAPH, CLASSIC_ELECTRIBE_WITHOUT_STRIPS } from '../../src/audio/graph/defaultElectribeGraph';
import { PatchController } from '../../src/audio/graph/patchController';
import type { AudioGraphConfig, CompiledAudioGraph } from '../../src/audio/graph/types';
import { MixerHost, STRIP_SETTLE_MS, liveStripProvider, type StripEntryListener } from '../../src/audio/mixer/MixerHost';
import { mixLaneTarget, mixLaneValue } from '../../src/audio/mixer/mixParams';
import { MIX_TRACK_KEYS, NEUTRAL_MIXER, withStrip } from '../../src/audio/mixer/model';
import { uniformStepTiming } from '../../src/arrangement/stepTiming';
import { OfflineMixer } from '../../src/audio/mixer/renderStrip';
import { bounceBuffersThroughOfflineGraph } from '../../src/audio/offline/compileOfflineGraph';
import { createReverbImpulseResponse } from '../../src/audio/impulseResponses';
import { mixerStore } from '../../src/stores/mixerStore';
import type { MixTrackKey, SongMixer, UnifiedAutomationLane } from '../../src/types';

const RATE = 48000;
const STEP_S = 0.125;
const STEPS = 16;
const FRAMES = RATE * STEP_S * STEPS;

/** Seeded, so two graphs get the same reverb. */
function impulse(context: BaseAudioContext): AudioBuffer {
    const random = Math.random;
    let seed = 1;
    Math.random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    try {
        return createReverbImpulseResponse(context, 0.5, 1);
    } finally {
        Math.random = random;
    }
}

/**
 * Noise on a coarse binary grid: sums of these are exact in any order.
 * Chromium adds the inputs of a node in an order that differs per run.
 */
function testSignal(context: BaseAudioContext, seed: number): AudioBuffer {
    const buffer = context.createBuffer(2, FRAMES, RATE);
    let state = seed;
    for (let ch = 0; ch < 2; ch++) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < FRAMES; i++) {
            state = (state * 48271) % 2147483647;
            data[i] = Math.round((state / 2147483647 - 0.5) * 512) / 2048;
        }
    }
    return buffer;
}

function play(context: BaseAudioContext, buffer: AudioBuffer, into: AudioNode): void {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(into);
    source.start(0);
}

const channels = (buffer: AudioBuffer) => [buffer.getChannelData(0), buffer.getChannelData(1)];

/** Largest sample difference from frame `from` on, and the loudest sample of `a`. */
function compare(a: AudioBuffer, b: AudioBuffer, from = 0): { diff: number; peak: number } {
    let diff = 0;
    let peak = 0;
    channels(a).forEach((side, ch) => {
        const other = channels(b)[ch];
        for (let i = from; i < side.length; i++) {
            diff = Math.max(diff, Math.abs(side[i] - other[i]));
            peak = Math.max(peak, Math.abs(side[i]));
        }
    });
    return { diff, peak };
}

/** One render each. The FX buses sum exactly; the dry inputs are past level stages, so each plays alone. */
const SOURCE_GROUPS = [
    ['synthABus', 'synthBBus', 'samplerBus'],
    ['drumkit'],
    ['samplerSustain'],
    ['audioTrack1'],
    ['audioTrack8'],
];

/**
 * `patch` without the 303 voices. Their idle drive shapers put out a constant
 * -60 dB offset: off the exact grid, and in a bounce added after the strips.
 */
const without303 = (patch: AudioGraphConfig): AudioGraphConfig => ({
    ...patch,
    edges: patch.edges.filter((edge) => !['bass1Pan', 'bass2Pan', 'lead303Pan'].includes(edge.from)),
});
const PARITY_PATCH = without303(CLASSIC_ELECTRIBE_GRAPH);

function feed(context: BaseAudioContext, graph: CompiledAudioGraph, sources: readonly string[]): void {
    sources.forEach((id, i) => {
        const node = graph.ports.get(id)?.input ?? graph.nodes.get(id);
        if (!node) throw new Error(`no node ${id}`);
        play(context, testSignal(context, i + 1), node);
    });
}

async function renderPatch(
    sources: readonly string[],
    build: (context: OfflineAudioContext) => CompiledAudioGraph,
): Promise<AudioBuffer> {
    const context = new OfflineAudioContext(2, FRAMES, RATE);
    feed(context, build(context), sources);
    return context.startRendering();
}

/** The running app: a strip's edits and lanes reach `mixer`'s channel through the host. */
function live(
    context: OfflineAudioContext,
    patch: AudioGraphConfig = CLASSIC_ELECTRIBE_GRAPH,
    onEntry: StripEntryListener = () => {},
): { graph: CompiledAudioGraph; host: MixerHost } {
    const controller = new PatchController(patch);
    const graph = controller.compile(context as unknown as AudioContext, {
        createReverbImpulse: impulse,
        createChannelStrip: liveStripProvider,
    });
    return { graph, host: new MixerHost(controller, graph, onEntry) };
}

/** A song whose mixer was never touched against the same patch without one. */
async function neutralAgainstNoMixer(): Promise<{ diff: number; peak: number }[]> {
    mixerStore.reset();
    const results = [];
    for (const sources of SOURCE_GROUPS) {
        const without = await renderPatch(sources, (context) =>
            compileAudioGraph(context as unknown as AudioContext, without303(CLASSIC_ELECTRIBE_WITHOUT_STRIPS), { createReverbImpulse: impulse }));
        const mixed = await renderPatch(sources, (context) => live(context, PARITY_PATCH).graph);
        results.push(compare(without, mixed));
    }
    return results;
}

/**
 * Every channel edited on the running graph and undone, against a patch without a mixer.
 * `settled` is the difference once the 0.5 s reverb impulse is over. Where the FX chain
 * plays nothing else, the end of that tail leaves one block at -88 dB. That is the
 * browser's: a plain gain cabled to the reverb and taken off again does the same.
 */
async function undoneAgainstNoMixer(): Promise<{ diff: number; settled: number; peak: number }[]> {
    const results = [];
    for (const sources of SOURCE_GROUPS) {
        const without = await renderPatch(sources, (context) =>
            compileAudioGraph(context as unknown as AudioContext, without303(CLASSIC_ELECTRIBE_WITHOUT_STRIPS), { createReverbImpulse: impulse }));
        mixerStore.reset();
        const context = new OfflineAudioContext(2, FRAMES, RATE);
        const { graph, host } = live(context, PARITY_PATCH);
        mixerStore.set(MIX_TRACK_KEYS.reduce((mixer, key) => withStrip(mixer, key, PART_A), NEUTRAL_MIXER));
        if (graph.absentStrips.size > 0) throw new Error('the edit brought no strip in');
        mixerStore.set(NEUTRAL_MIXER);
        await new Promise((resolve) => setTimeout(resolve, STRIP_SETTLE_MS + 100));
        feed(context, graph, sources);
        const undone = await context.startRendering();
        results.push({ ...compare(without, undone), settled: compare(without, undone, RATE).diff });
        host.dispose();
    }
    return results;
}

const PART_A = { gainDb: -6, pan: 0.4, eq: { lowGain: 6, lowFreq: 200, highMidGain: -8 }, reverbSend: 0.4, delaySend: 0.3 };

const LANES: UnifiedAutomationLane[] = [
    { target: 'synthA', parameter: 'mixGain', points: [0.7, 0.5, 0.8] },
    { target: 'synthA', parameter: 'mixLowGain', points: [0.5, 0.9, 0.2] },
    { target: 'synthA', parameter: 'mixReverbSend', points: [0, 0.6, 0.1] },
].map((lane, i) => ({
    ...lane,
    id: `lane-${i}`,
    enabled: true,
    interpolation: 'step',
    points: lane.points.map((value, k) => ({ step: k * 5, value })),
}) as UnifiedAutomationLane);

/** One track through its strip and the master: the live graph against the stem + bounce route. */
async function liveAgainstBounce(automated: boolean): Promise<{ diff: number; peak: number; effect: number }> {
    const mixer: SongMixer = withStrip(NEUTRAL_MIXER, 'partA', PART_A);
    const lanes = automated ? LANES : [];

    const renderLive = async (song: SongMixer, withLanes: boolean) => {
        mixerStore.set(song);
        const context = new OfflineAudioContext(2, FRAMES, RATE);
        const { graph, host } = live(context, PARITY_PATCH);
        if (withLanes) {
            for (const lane of LANES) {
                for (const { step, value } of lane.points) {
                    const { track, param } = mixLaneTarget(lane.target, lane.parameter)!;
                    host.automate(track, param, mixLaneValue(lane.parameter, value), step * STEP_S);
                }
            }
        }
        play(context, testSignal(context, 7), graph.nodes.get('synthABus')!);
        const rendered = await context.startRendering();
        host.dispose();
        return rendered;
    };
    const wet = await renderLive(mixer, automated);
    const dry = await renderLive(NEUTRAL_MIXER, false);
    mixerStore.reset();

    const offline = new OfflineMixer({
        mixer, lanes,
        timeline: { totalSteps: STEPS, stepCount: STEPS, songMode: false },
        timing: uniformStepTiming(STEP_S, 120), sampleRate: RATE, reverbType: 'plate', sends: true,
    });
    const scratch = new OfflineAudioContext(2, 1, RATE);
    const stem = await offline.apply('partA', testSignal(scratch, 7));
    const { buffer } = await bounceBuffersThroughOfflineGraph({
        buffers: [stem],
        busBuffers: offline.busBuffers(),
        durationSeconds: FRAMES / RATE,
        sampleRate: RATE,
        patch: PARITY_PATCH,
        wam2: null,
        loudness: { enabled: false },
        compile: { createReverbImpulse: impulse },
    });
    return { ...compare(wet, buffer), effect: compare(wet, dry).diff };
}

/** With `track`'s strip set to `strip`: the level the kick and the closed hat play a sine at, in dB. */
async function drumLevels(track: MixTrackKey, strip: Parameters<typeof withStrip>[2], hz: number): Promise<{ kick: number; closedHat: number }> {
    mixerStore.set(withStrip(NEUTRAL_MIXER, track, strip));
    const out = { kick: 0, closedHat: 0 };
    for (const drum of ['kick', 'closedHat'] as const) {
        const context = new OfflineAudioContext(2, RATE, RATE);
        const entries = new Map<MixTrackKey, AudioNode>();
        const { graph, host } = live(context, CLASSIC_ELECTRIBE_GRAPH, (key, input) => { if (input) entries.set(key, input); });
        const osc = context.createOscillator();
        osc.frequency.value = hz;
        const level = context.createGain();
        level.gain.value = 0.05;
        osc.connect(level);
        level.connect(entries.get(drum) ?? graph.ports.get('drumkit')?.input ?? graph.nodes.get('drumkit')!);
        osc.start(0);
        const rendered = await context.startRendering();
        host.dispose();
        const tail = rendered.getChannelData(0).subarray(RATE / 2);
        const rms = Math.sqrt(tail.reduce((sum, v) => sum + v * v, 0) / tail.length);
        out[drum] = 20 * Math.log10(rms / (0.05 / Math.SQRT2));
    }
    mixerStore.reset();
    return out;
}

const api = { neutralAgainstNoMixer, undoneAgainstNoMixer, liveAgainstBounce, drumLevels };
export type MixerParity = typeof api;
(window as unknown as { mixerParity: MixerParity }).mixerParity = api;
