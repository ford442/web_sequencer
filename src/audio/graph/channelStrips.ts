/**
 * The mixer's channel strips as patch nodes (#1796).
 *
 * One `channelStrip` node per channel, `fixed` like the 303 strips in
 * `engineStrips.ts`, so a WAM insert or a user filter can be cabled on either
 * side of it:
 *
 *   Synth A bus, 303 Lead          → Mix Synth A  → master FX
 *   Synth B bus, 303 Bass          → Mix Synth B  → master FX
 *   303 Bass 2                     → Mix Bass 2   → master FX
 *   Sampler bus (+ one-shots)      → Mix Sampler  → master FX
 *   sustain, choir sum             → Mix Sampler (dry) → master gain
 *   drum kit outputs 1–4           → Mix Kick / Snare / Closed / Open Hat → Drum Kit
 *   audio track n                  → Mix Audio n  → master gain
 *
 * **A neutral strip does not exist in the audio graph.** Like the optional
 * master limiter, the compiler leaves it out and splices its cables, so a song
 * that never touched the mixer has the same nodes and connections as before
 * there was one. `PatchController.engageStrip` puts it in when it is first used.
 *
 * Two strips also take audio that does not arrive by cable (`entry`): the drum
 * worklet's per-voice outputs, and the one-shots the sampler schedules per hit.
 * While such a strip is left out, that audio goes straight to the `entry` node,
 * as it always has (the kit's summed output for the drums).
 */

import { AUDIO_TRACK_KEYS } from '@/constants/song';
import type { MixTrackKey } from '@/types/song';
import type { AudioGraphConfig, ChannelStripConfig, GraphEdgeSpec, GraphNodeId, GraphNodeSpec } from './types';

interface StripSpec {
    id: GraphNodeId;
    label: string;
    track: MixTrackKey;
    /** Nodes whose cable to `sink` the strip sits on. */
    sources: readonly GraphNodeId[];
    sink: GraphNodeId;
    /** Set when audio also enters the strip from outside the patch. */
    entry?: true;
}

const STRIPS: readonly StripSpec[] = [
    { id: 'mixPartA', label: 'Mix Synth A', track: 'partA', sources: ['synthABus', 'lead303Pan'], sink: 'masterSaturation' },
    { id: 'mixPartB', label: 'Mix Synth B', track: 'partB', sources: ['synthBBus', 'bass1Pan'], sink: 'masterSaturation' },
    { id: 'mixBass2', label: 'Mix Bass 2', track: 'bass2', sources: ['bass2Pan'], sink: 'masterSaturation' },
    { id: 'mixKick', label: 'Mix Kick', track: 'kick', sources: [], sink: 'drumkit', entry: true },
    { id: 'mixSnare', label: 'Mix Snare', track: 'snare', sources: [], sink: 'drumkit', entry: true },
    { id: 'mixClosedHat', label: 'Mix Closed Hat', track: 'closedHat', sources: [], sink: 'drumkit', entry: true },
    { id: 'mixOpenHat', label: 'Mix Open Hat', track: 'openHat', sources: [], sink: 'drumkit', entry: true },
    { id: 'mixSampler', label: 'Mix Sampler', track: 'sampler', sources: ['samplerBus'], sink: 'masterSaturation', entry: true },
    { id: 'mixSamplerDry', label: 'Mix Sampler (dry)', track: 'sampler', sources: ['samplerSustain', 'choirSum'], sink: 'masterGain' },
    ...AUDIO_TRACK_KEYS.map((track, i): StripSpec => ({
        id: `mixAudio${i + 1}`,
        label: `Mix Audio ${i + 1}`,
        track,
        sources: [`audioTrack${i + 1}`],
        sink: 'masterGain',
    })),
];

function stripNode({ id, label, track, sink, entry }: StripSpec): GraphNodeSpec {
    const config: ChannelStripConfig = entry ? { track, entry: sink } : { track };
    return { id, label, fixed: true, factory: 'channelStrip', config };
}

/** The channel a strip node belongs to. */
export function stripConfigOf(spec: Pick<GraphNodeSpec, 'factory' | 'config'>): ChannelStripConfig | null {
    if (spec.factory !== 'channelStrip') return null;
    const config = spec.config as Partial<ChannelStripConfig> | undefined;
    return typeof config?.track === 'string' ? (config as ChannelStripConfig) : null;
}

const isPlain = (edge: GraphEdgeSpec) => edge.gain === undefined || edge.gain === 1;

/** A strip for one source alone, on the channel of `strip` (a node or its spec). */
function ownStrip(strip: Pick<GraphNodeSpec, 'id' | 'label'>, track: MixTrackKey, source: GraphNodeId): GraphNodeSpec {
    return { id: `${strip.id}~${source}`, label: strip.label, fixed: true, factory: 'channelStrip', config: { track } };
}

/**
 * Put `slot` in front of everything cabled into `attach`, leaving alone the
 * audio that reaches `attach` without a cable. That audio shares a strip with
 * the cabled sources (the sampler's one-shots), so those move to their own.
 */
export function insertBefore(
    nodes: GraphNodeSpec[],
    edges: readonly GraphEdgeSpec[],
    attach: GraphNodeId,
    slot: GraphNodeId,
): GraphEdgeSpec[] {
    const entryStrips = new Map(
        nodes.flatMap((node) => {
            const strip = stripConfigOf(node);
            return strip?.entry === attach ? [[node.id, { node, track: strip.track }] as const] : [];
        }),
    );
    const result: GraphEdgeSpec[] = [];
    const inserted: GraphEdgeSpec[] = [];
    for (const edge of edges) {
        const shared = entryStrips.get(edge.to);
        if (shared) {
            const own = ownStrip(shared.node, shared.track, edge.from);
            nodes.push(own);
            result.push({ ...edge, to: own.id });
            inserted.push({ from: own.id, to: slot });
        } else if (edge.to === attach && !entryStrips.has(edge.from)) {
            inserted.push({ from: edge.from, to: slot });
        } else {
            result.push(edge);
        }
    }
    return [...result, ...inserted, { from: slot, to: attach }];
}

/** Where to cut to insert between `from` and `to`: on the source's side of a strip that sits on that cable. */
export function insertPoint(
    nodes: readonly GraphNodeSpec[],
    edges: readonly GraphEdgeSpec[],
    from: GraphNodeId,
    to: GraphNodeId,
): GraphNodeId {
    const between = nodes.find(
        (node) =>
            node.factory === 'channelStrip'
            && edges.some((edge) => edge.from === from && edge.to === node.id)
            && edges.some((edge) => edge.from === node.id && edge.to === to),
    );
    return between?.id ?? to;
}

/**
 * Put the channel strips a patch lacks onto its cables. The stock patch is
 * built with this, and a patch saved before v7 is upgraded with it.
 *
 * A source still on its stock cable shares its channel's strip. One the user
 * routed somewhere else gets a strip of its own (`mixSampler~samplerBus`) that
 * takes over all its cables, so the mixer reaches it and the routing stands.
 * Returns the input object when no strip was missing.
 */
export function withChannelStrips(config: AudioGraphConfig): AudioGraphConfig {
    const ids = new Set(config.nodes.map((node) => node.id));
    const nodes = [...config.nodes];
    let edges: GraphEdgeSpec[] = config.edges;

    for (const spec of STRIPS) {
        if (ids.has(spec.id) || !ids.has(spec.sink)) continue;
        const sources = spec.sources.filter((source) => ids.has(source));
        if (sources.length === 0 && !spec.entry) continue;

        const stock = sources.filter((source) => edges.some((e) => e.from === source && e.to === spec.sink && isPlain(e)));
        const rerouted = sources.filter((source) => !stock.includes(source) && edges.some((e) => e.from === source));

        nodes.push(stripNode(spec));
        ids.add(spec.id);
        edges = edges.map((e) => (stock.includes(e.from) && e.to === spec.sink ? { ...e, to: spec.id } : e));
        edges.push({ from: spec.id, to: spec.sink });

        for (const source of rerouted) {
            const own = ownStrip(spec, spec.track, source);
            nodes.push(own);
            ids.add(own.id);
            edges = edges.map((e) => (e.from === source ? { ...e, from: own.id } : e));
            edges.push({ from: source, to: own.id });
        }
    }
    return edges === config.edges ? config : { ...config, nodes, edges };
}

/**
 * Splice `id` out of `edges`: each cable into it goes on to each of its
 * destinations. Order is kept (a spliced cable takes the slot of the incoming
 * one) and so is the send level of whichever half has one.
 */
export function spliceOut(edges: readonly GraphEdgeSpec[], id: GraphNodeId): GraphEdgeSpec[] {
    const outgoing = edges.filter((edge) => edge.from === id);
    const result: GraphEdgeSpec[] = [];
    for (const edge of edges) {
        if (edge.from === id) continue;
        if (edge.to !== id) {
            result.push(edge);
            continue;
        }
        for (const out of outgoing) {
            // A loop that only closed through the absent node is gone.
            if (out.to === edge.from) continue;
            const gain = edge.gain ?? out.gain;
            result.push(gain === undefined ? { from: edge.from, to: out.to } : { from: edge.from, to: out.to, gain });
        }
    }
    return result;
}

/** Whether leaving `spec` out and splicing its cables sounds exactly like passing audio through it. */
function canLeaveOut(edges: readonly GraphEdgeSpec[], spec: GraphNodeSpec, entry: GraphNodeId | undefined): boolean {
    const incoming = edges.filter((edge) => edge.to === spec.id);
    const outgoing = edges.filter((edge) => edge.from === spec.id);
    // Audio from outside the patch bypasses an absent strip straight to `entry`.
    if (entry !== undefined && !(outgoing.length === 1 && outgoing[0].to === entry && isPlain(outgoing[0]))) return false;
    for (const a of incoming) {
        for (const b of outgoing) {
            if (a.from === b.to) return false;
            // Two send levels in a row are one product, which no single cable had.
            if (!isPlain(a) && !isPlain(b)) return false;
            // Web Audio joins a repeated connection into one, which would lose a copy.
            if (edges.some((edge) => edge.from === a.from && edge.to === b.to)) return false;
        }
    }
    return true;
}

/** The strips a patch needs as real nodes even while they are neutral, because of how the user cabled them. */
export function requiredStrips(config: Pick<AudioGraphConfig, 'nodes' | 'edges'>): Set<GraphNodeId> {
    const required = new Set<GraphNodeId>();
    let { edges } = config;
    for (const node of config.nodes) {
        if (node.factory !== 'channelStrip') continue;
        if (canLeaveOut(edges, node, stripConfigOf(node)?.entry)) edges = spliceOut(edges, node.id);
        else required.add(node.id);
    }
    return required;
}
