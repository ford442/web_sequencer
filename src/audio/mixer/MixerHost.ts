/**
 * Plays the song's mixer (`mixerStore`) on the running patch (#1796).
 *
 * The strips are patch nodes that stay out of the audio graph while they are
 * neutral (`graph/channelStrips.ts`). This host puts one in the first time its
 * channel is edited or automated, and keeps the ones that are in on the
 * store's values. A strip edited back to neutral (undo, a reset fader) is taken
 * out again once its values have settled there, so the swap is silent. One that
 * only lanes use stays, or it would come and go with every PLAY.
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
import { stripValue, type StripParam } from './mixParams';
import { FOLLOWER_WINDOW } from '../modulation/envelope';
import { reachableFrom, sendBusNode } from './sendBuses';

/** How long a strip is neutral before it leaves the graph: far past the glide of its last edit. */
export const STRIP_SETTLE_MS = 500;

const SENDS: readonly SendBus[] = ['reverbSend', 'delaySend'];

/** Compiles the strips the song uses, and leaves the neutral ones out. */
export const liveStripProvider: ChannelStripProvider = (context, { config, required }) => {
    const strip = mixerStore.getSnapshot()[config.track];
    return required || !isNeutralStrip(strip) ? new ChannelStrip(context, strip) : null;
};

/**
 * Called when a strip that also takes audio from outside the patch comes in
 * (send that audio to `input`) or leaves (null: send it where it went before).
 */
export type StripEntryListener = (track: MixTrackKey, input: AudioNode | null) => void;

/** Listens to a channel after its strip, for the envelope followers. */
export interface StripTap {
    /** RMS level right now. */
    rms(): number;
    release(): void;
}

export class MixerHost {
    private readonly controller: PatchController;
    private readonly graph: CompiledAudioGraph;
    private readonly onEntry: StripEntryListener;
    /** Strip nodes of the patch, by channel (the sampler has two). */
    private readonly nodes = new Map<MixTrackKey, GraphNodeId[]>();
    private readonly entered = new Set<GraphNodeId>();
    /** Channels the song's own settings have brought in: these leave again at neutral. */
    private readonly edited = new Set<MixTrackKey>();
    /** Taps on each channel: a strip that is listened to stays in, neutral or not. */
    private readonly taps = new Map<MixTrackKey, number>();
    private settling: ReturnType<typeof setTimeout> | undefined;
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
        clearTimeout(this.settling);
        for (const stop of this.stops) stop();
    }

    /** An automation lane sets `param` of `track` (in its own unit) at context time `time`. */
    automate(track: MixTrackKey, param: StripParam, value: number, time: number): void {
        const ids = this.nodes.get(track) ?? [];
        if (ids.some((id) => this.controller.engageStrip(id))) this.reconcile();
        for (const id of ids) this.graph.ports.get(id)?.strip?.automate(param, value, time);
    }

    /** A modulator lets go of `param`: back to the song's own setting at context time `time`. */
    releaseParam(track: MixTrackKey, param: StripParam, time: number): void {
        const own = stripValue(mixerStore.getSnapshot()[track], param);
        for (const id of this.nodes.get(track) ?? []) this.graph.ports.get(id)?.strip?.releaseParam(param, own, time);
        this.settle();
    }

    /** Listen to `track` after its strip (post fader), bringing the strip in. Null when the patch has none. */
    tap(track: MixTrackKey): StripTap | null {
        const ids = this.nodes.get(track) ?? [];
        this.taps.set(track, (this.taps.get(track) ?? 0) + 1);
        this.edited.add(track);
        let engaged = false;
        for (const id of ids) engaged = this.controller.engageStrip(id) || engaged;
        if (engaged) this.reconcile();
        const strips = ids.flatMap((id) => this.graph.ports.get(id)?.strip ?? []);
        const untap = () => {
            const left = (this.taps.get(track) ?? 1) - 1;
            if (left > 0) this.taps.set(track, left);
            else this.taps.delete(track);
            this.settle();
        };
        if (strips.length === 0) {
            untap();
            return null;
        }
        const analyser = strips[0].output.context.createAnalyser();
        analyser.fftSize = FOLLOWER_WINDOW;
        for (const strip of strips) strip.output.connect(analyser);
        const frames = new Float32Array(analyser.fftSize);
        return {
            rms: () => {
                analyser.getFloatTimeDomainData(frames);
                let sum = 0;
                for (let i = 0; i < frames.length; i++) sum += frames[i] * frames[i];
                return Math.sqrt(sum / frames.length);
            },
            release: () => {
                for (const strip of strips) strip.output.disconnect(analyser);
                untap();
            },
        };
    }

    /** Transport stop: every strip returns to the song's own settings. */
    release(): void {
        for (const strip of this.strips()) strip[1].release();
        this.settle();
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
            if (isNeutralStrip(mixer[track])) continue;
            this.edited.add(track);
            for (const id of ids) this.controller.engageStrip(id);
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
        this.settle();
    }

    /** Edited strips that are neutral now and that no lane holds and nothing listens to. */
    private idleTracks(): MixTrackKey[] {
        const mixer = mixerStore.getSnapshot();
        return [...this.edited].filter((track) => isNeutralStrip(mixer[track]) && !this.taps.has(track)
            && (this.nodes.get(track) ?? []).every((id) => !this.graph.ports.get(id)?.strip?.isAutomated));
    }

    /** Take idle strips out once nothing has been edited for {@link STRIP_SETTLE_MS}. */
    private settle(): void {
        clearTimeout(this.settling);
        if (this.idleTracks().length > 0) this.settling = setTimeout(() => this.takeOut(), STRIP_SETTLE_MS);
    }

    private takeOut(): void {
        const nodes = this.controller.getConfig().nodes;
        for (const track of this.idleTracks()) {
            this.edited.delete(track);
            for (const id of this.nodes.get(track) ?? []) {
                const strip = this.graph.ports.get(id)?.strip;
                if (!strip || !this.controller.disengageStrip(id)) continue;
                for (const send of SENDS) strip.setBus(send, null);
                this.entered.delete(id);
                const node = nodes.find((candidate) => candidate.id === id);
                if (node && stripConfigOf(node)?.entry) this.onEntry(track, null);
            }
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
