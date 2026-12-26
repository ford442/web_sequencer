/**
 * Plays the song's mixer (`mixerStore`) on the running patch (#1796).
 *
 * The strips are patch nodes that stay out of the audio graph while they are
 * neutral (`graph/channelStrips.ts`). This host puts one in the first time its
 * channel is edited or automated, and keeps the ones that are in on the
 * store's values. Once in, a strip stays until the engine is rebuilt: taking
 * it out again at 0 dB would save little and could click.
 */

import type { MixTrackKey } from '@/types/song';
import { mixerStore } from '@/stores/mixerStore';
import { transportMixStore } from '@/stores/transportMixStore';
import { stripConfigOf } from '../graph/channelStrips';
import type { ChannelStripProvider } from '../graph/compileGraph';
import type { PatchController } from '../graph/patchController';
import type { CompiledAudioGraph, GraphNodeId } from '../graph/types';
import { ChannelStrip, type SendBus } from './ChannelStrip';
import { isNeutralStrip } from './model';
import type { StripParam } from './mixParams';
import { reachableFrom, sendBusNode } from './sendBuses';

const SENDS: readonly SendBus[] = ['reverbSend', 'delaySend'];

/** Compiles the strips the song uses, and leaves the neutral ones out. */
export const liveStripProvider: ChannelStripProvider = (context, { config, required }) => {
    const strip = mixerStore.getSnapshot()[config.track];
    return required || !isNeutralStrip(strip) ? new ChannelStrip(context, strip) : null;
};

/** Called when a strip that also takes audio from outside the patch comes in: send that audio to `input`. */
export type StripEntryListener = (track: MixTrackKey, input: AudioNode) => void;

export class MixerHost {
    private readonly controller: PatchController;
    private readonly graph: CompiledAudioGraph;
    private readonly onEntry: StripEntryListener;
    /** Strip nodes of the patch, by channel (the sampler has two). */
    private readonly nodes = new Map<MixTrackKey, GraphNodeId[]>();
    private readonly entered = new Set<GraphNodeId>();
    private readonly stops: (() => void)[];

    /** `graph` was compiled by `controller` with {@link liveStripProvider}. */
    constructor(controller: PatchController, graph: CompiledAudioGraph, onEntry: StripEntryListener) {
        this.controller = controller;
        this.graph = graph;
        this.onEntry = onEntry;
        for (const node of controller.getConfig().nodes) {
            const strip = stripConfigOf(node);
            if (strip) this.nodes.set(strip.track, [...(this.nodes.get(strip.track) ?? []), node.id]);
        }
        this.stops = [
            mixerStore.subscribe(() => this.reconcile()),
            transportMixStore.subscribe(() => this.connectSends()),
            // A cable edit may bring a strip in, or close a loop through a send.
            controller.subscribe(() => this.reconcile()),
        ];
    }

    dispose(): void {
        for (const stop of this.stops) stop();
    }

    /** An automation lane sets `param` of `track` (in its own unit) at context time `time`. */
    automate(track: MixTrackKey, param: StripParam, value: number, time: number): void {
        const ids = this.nodes.get(track) ?? [];
        if (ids.some((id) => this.controller.engageStrip(id))) this.reconcile();
        for (const id of ids) this.graph.ports.get(id)?.strip?.automate(param, value, time);
    }

    /** Transport stop: every strip returns to the song's own settings. */
    release(): void {
        for (const strip of this.strips()) strip[1].release();
    }

    private *strips(): Generator<[GraphNodeId, ChannelStrip, MixTrackKey]> {
        for (const [track, ids] of this.nodes) {
            for (const id of ids) {
                const strip = this.graph.ports.get(id)?.strip;
                if (strip) yield [id, strip, track];
            }
        }
    }

    private reconcile(): void {
        const mixer = mixerStore.getSnapshot();
        for (const [track, ids] of this.nodes) {
            if (!isNeutralStrip(mixer[track])) for (const id of ids) this.controller.engageStrip(id);
        }
        this.connectSends();
        const nodes = this.controller.getConfig().nodes;
        for (const [id, strip, track] of this.strips()) {
            strip.apply(mixer[track]);
            if (this.entered.has(id)) continue;
            this.entered.add(id);
            const node = nodes.find((candidate) => candidate.id === id);
            if (node && stripConfigOf(node)?.entry) this.onEntry(track, strip.input);
        }
    }

    private connectSends(): void {
        const { reverbType } = transportMixStore.getSnapshot();
        const edges = [...this.controller.getConfig().edges, ...this.controller.getLiveEdges()];
        const buses = SENDS.map((send) => {
            const id = sendBusNode(send, reverbType);
            return { send, bus: this.graph.nodes.get(id) ?? null, returnsTo: reachableFrom(edges, id) };
        });
        for (const [id, strip] of this.strips()) {
            for (const { send, bus, returnsTo } of buses) strip.setBus(send, returnsTo.has(id) ? null : bus);
        }
    }
}

let activeHost: MixerHost | null = null;

export function getMixerHost(): MixerHost | null {
    return activeHost;
}

/** Publish the running engine's host (null at teardown); the previous one is disposed. */
export function setMixerHost(host: MixerHost | null): void {
    if (activeHost !== host) activeHost?.dispose();
    activeHost = host;
}
