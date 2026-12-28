import { makeDistortionCurve } from '../../hooks/audioEngine/distortion';
import { createReverbImpulseResponse } from '../impulseResponses';
import { WamSlotPorts } from '../wam/WamSlotPorts';
import { assertSafeGraphCycles } from './cycleCheck';
import {
    defaultEngineVoiceProvider,
    engineVoiceOf,
    isEngineVoiceFactory,
    type EngineVoiceProvider,
} from './engineVoices';
import { edgeKey, validateGraph } from './graphOps';
import { requiredStrips, spliceOut, stripConfigOf } from './channelStrips';
import { ChannelStrip } from '../mixer/ChannelStrip';
import { createEq4 } from '../mixer/eq4';
import { NEUTRAL_STRIP } from '../mixer/model';
import {
    LowpassModeSwitch,
    isModalLowpass,
    normalizeLowpassMode,
    type OpenrbLowpassProvider,
} from './lowpassMode';
import type { PcfNodeProvider, PcfNodeRequest } from '../pcf/pcfInsert';
import type {
    AnalyserConfig,
    AudioGraphConfig,
    BiquadFilterConfig,
    CompiledAudioGraph,
    ConvolverConfig,
    DelayConfig,
    DynamicsCompressorConfig,
    GainConfig,
    GraphConnectionRecord,
    GraphEdgeSpec,
    GraphNodeFactory,
    GraphNodeId,
    GraphNodeRole,
    GraphNodeSpec,
    GraphPortPair,
    PcfNodeConfig,
    StereoPannerConfig,
    TrackMonitorConfig,
    WaveShaperConfig,
    ChannelStripConfig,
} from './types';
import type { Eq4Settings } from '@/types/song';

export interface ChannelStripRequest {
    nodeId: GraphNodeId;
    config: ChannelStripConfig;
    /** The user cabled this strip so that it cannot be left out, neutral or not. */
    required: boolean;
}

/** Builds a channel strip, or returns null to leave it out and splice its cables. */
export type ChannelStripProvider = (context: BaseAudioContext, request: ChannelStripRequest) => ChannelStrip | null;

export interface CompileGraphOptions {
    /** When false, skip masterPanner and connect masterGain → destination directly. */
    useStereoPanner?: boolean;
    createReverbImpulse?: (context: BaseAudioContext, preset: 'room' | 'plate' | 'hall') => AudioBuffer;
    /**
     * Supplies the master true-peak limiter / loudness-meter node.
     *
     * The stage is an AudioWorklet, so its module has to be loaded before the
     * graph is compiled — see `createMasterLoudnessStage`. Returning `null`
     * (the default) omits the node and bridges the chain straight to the
     * destination, so a browser that cannot register the worklet still plays.
     */
    createMasterLimiterNode?: (context: BaseAudioContext) => AudioNode | null;
    /**
     * Supplies the master PCF's ports (`PcfEffect.input` / `.output`).
     *
     * Like the limiter it is an AudioWorklet whose module loads before the
     * graph compiles, so the host builds it. Returning `null` (the default)
     * bridges `masterPanner` straight to the limiter. The request carries the
     * node's config (its `filterMode`), for a host that builds a `PcfInsert`.
     */
    createMasterPcf?: (context: BaseAudioContext, request: PcfNodeRequest) => GraphPortPair | null;
    /**
     * Builds a PCF the user placed (`pcf` factory; `createPcfNodeProvider`).
     * Returning `null` (the default) omits the node and bridges its cables, so
     * a patch with a PCF still plays where the PCF worklet cannot.
     */
    createPcfNode?: PcfNodeProvider;
    /**
     * Builds the socket a first-party engine (`open303Voice`, `drumkitVoice`,
     * …) attaches to. The default makes a plain port pair; the engine plugs its
     * worklet output in after it boots. Returning `null` omits the node and its
     * edges are bridged, like an absent limiter.
     */
    createEngineVoice?: EngineVoiceProvider;
    /**
     * Builds the mixer's channel strips (`liveStripProvider`). The default
     * plays every strip neutral, so only a strip the cabling needs is built.
     */
    createChannelStrip?: ChannelStripProvider;
    /**
     * Builds the openrb (ReBirth PCF) branch of a low-pass node whose mode can
     * switch (`isModalLowpass`). Returning `null` (the default: the opt-in
     * module is not loaded) leaves the node on its RBJ biquad in every mode.
     */
    createOpenrbLowpass?: OpenrbLowpassProvider;
    /**
     * Reject configs that fail `validateGraph` (cycles, dangling edges,
     * duplicate ids) instead of compiling them. On by default: a user-authored
     * patch must not be able to wire a runaway loop into the audio thread.
     * Disable only for tests that compile a deliberately partial subgraph.
     */
    validate?: boolean;
}

const DEFAULT_OPTIONS: Required<CompileGraphOptions> = {
    useStereoPanner: true,
    createMasterLimiterNode: () => null,
    createMasterPcf: () => null,
    createPcfNode: () => null,
    createEngineVoice: defaultEngineVoiceProvider,
    createChannelStrip: (context, { required }) => (required ? new ChannelStrip(context, NEUTRAL_STRIP) : null),
    createOpenrbLowpass: () => null,
    validate: true,
    createReverbImpulse: (context, preset) => {
        switch (preset) {
            case 'room':
                return createReverbImpulseResponse(context, 0.5, 1.0);
            case 'plate':
                return createReverbImpulseResponse(context, 1.5, 2.0);
            case 'hall':
                return createReverbImpulseResponse(context, 3.5, 3.0);
        }
    },
};

function asConfig<T>(config: GraphNodeSpec['config']): T {
    return (config ?? {}) as T;
}

function createNode(
    context: BaseAudioContext,
    spec: GraphNodeSpec,
    options: Required<CompileGraphOptions>,
    analysers: Map<GraphNodeId, AnalyserNode>,
    ports: Map<GraphNodeId, GraphPortPair>,
    required: ReadonlySet<GraphNodeId>,
): AudioNode | null {
    const { factory, id, config } = spec;

    if (isEngineVoiceFactory(factory)) {
        const socket = options.createEngineVoice(context, {
            nodeId: id,
            factory,
            voice: engineVoiceOf(spec),
        });
        if (!socket) return null;
        ports.set(id, { input: socket.input, output: socket.output, engineSocket: socket });
        return socket.output;
    }

    switch (factory as GraphNodeFactory) {
        case 'waveShaper': {
            const cfg = asConfig<WaveShaperConfig>(config);
            const node = context.createWaveShaper();
            node.curve = makeDistortionCurve(cfg.drive ?? 0);
            node.oversample = cfg.oversample ?? '4x';
            return node;
        }
        case 'biquadFilter': {
            const cfg = asConfig<BiquadFilterConfig>(config);
            const node = context.createBiquadFilter();
            node.type = cfg.type;
            const t = context.currentTime;
            if (cfg.frequency !== undefined) {
                node.frequency.setValueAtTime(cfg.frequency, t);
            }
            if (cfg.Q !== undefined) {
                node.Q.setValueAtTime(cfg.Q, t);
            }
            if (cfg.gain !== undefined) {
                node.gain.setValueAtTime(cfg.gain, t);
            }
            if (isModalLowpass(spec)) {
                // Both filters in parallel behind an A/B switch, so the mode
                // can change live; see lowpassMode.ts.
                const branch = options.createOpenrbLowpass(context, {
                    nodeId: id,
                    // Unset values are the BiquadFilterNode defaults.
                    frequency: cfg.frequency ?? 350,
                    Q: cfg.Q ?? 1,
                });
                const lowpass = new LowpassModeSwitch(
                    context,
                    node,
                    branch,
                    normalizeLowpassMode(cfg.filterMode),
                );
                ports.set(id, { input: lowpass.input, output: lowpass.output, lowpass });
                return lowpass.output;
            }
            return node;
        }
        case 'dynamicsCompressor': {
            const cfg = asConfig<DynamicsCompressorConfig>(config);
            const node = context.createDynamicsCompressor();
            const t = context.currentTime;
            if (cfg.threshold !== undefined) node.threshold.setValueAtTime(cfg.threshold, t);
            if (cfg.knee !== undefined) node.knee.setValueAtTime(cfg.knee, t);
            if (cfg.ratio !== undefined) node.ratio.setValueAtTime(cfg.ratio, t);
            if (cfg.attack !== undefined) node.attack.setValueAtTime(cfg.attack, t);
            if (cfg.release !== undefined) node.release.setValueAtTime(cfg.release, t);
            return node;
        }
        case 'gain': {
            const cfg = asConfig<GainConfig>(config);
            const node = context.createGain();
            node.gain.setValueAtTime(cfg.gain ?? 1, 0);
            return node;
        }
        case 'stereoPanner': {
            const cfg = asConfig<StereoPannerConfig>(config);
            if (!options.useStereoPanner || !context.createStereoPanner) {
                return null;
            }
            const node = context.createStereoPanner();
            node.pan.setValueAtTime(cfg.pan ?? 0, 0);
            return node;
        }
        case 'analyser': {
            const cfg = asConfig<AnalyserConfig>(config);
            const node = context.createAnalyser();
            if (cfg.fftSize !== undefined) node.fftSize = cfg.fftSize;
            if (cfg.smoothingTimeConstant !== undefined) {
                node.smoothingTimeConstant = cfg.smoothingTimeConstant;
            }
            return node;
        }
        case 'convolver': {
            const cfg = asConfig<ConvolverConfig>(config);
            const node = context.createConvolver();
            if (cfg.reverbPreset) {
                node.buffer = options.createReverbImpulse(context, cfg.reverbPreset);
            }
            return node;
        }
        case 'delay': {
            const cfg = asConfig<DelayConfig>(config);
            const node = context.createDelay(cfg.maxDelayTime ?? 2.0);
            node.delayTime.value = cfg.delayTime ?? 0.375;
            return node;
        }
        case 'trackMonitor': {
            const cfg = asConfig<TrackMonitorConfig>(config);
            const bus = context.createGain();
            bus.gain.value = cfg.busGain ?? 1;
            const analyser = context.createAnalyser();
            analyser.fftSize = cfg.analyserFftSize ?? 256;
            analyser.smoothingTimeConstant = cfg.analyserSmoothing ?? 0.55;
            bus.connect(analyser);
            analysers.set(id, analyser);
            return bus;
        }
        case 'masterLimiter':
            return options.createMasterLimiterNode(context);
        case 'masterPcf':
        case 'pcf': {
            const request = { nodeId: id, config: asConfig<PcfNodeConfig>(config) };
            const pair = factory === 'masterPcf'
                ? options.createMasterPcf(context, request)
                : options.createPcfNode(context, request);
            if (!pair) return null;
            ports.set(id, pair);
            return pair.output;
        }
        case 'eq4': {
            const eq = createEq4(context, asConfig<Partial<Eq4Settings>>(config));
            ports.set(id, { input: eq.input, output: eq.output });
            return eq.output;
        }
        case 'channelStrip': {
            const stripConfig = stripConfigOf(spec);
            if (!stripConfig) return null;
            const strip = options.createChannelStrip(context, { nodeId: id, config: stripConfig, required: required.has(id) });
            if (!strip) return null;
            ports.set(id, { input: strip.input, output: strip.output, strip });
            return strip.output;
        }
        case 'destination':
            return context.destination;
        case 'wamInstrumentSlot':
        case 'wamTrackInsert':
        case 'wamMasterInsert':
        case 'wamSendReturn': {
            const slot = new WamSlotPorts(context);
            ports.set(id, { input: slot.input, output: slot.output, wamSlot: slot });
            return slot.output;
        }
        default:
            throw new Error(`Unknown graph node factory: ${factory}`);
    }
}

/**
 * The cables between the nodes that were compiled: edges through an absent one
 * are spliced so the chain stays connected — the optional master limiter,
 * stereo panners on a context without `createStereoPanner`, engine nodes whose
 * provider declined, and neutral channel strips.
 */
export function bridgeAbsentNodes(
    edges: readonly GraphEdgeSpec[],
    absentIds: Iterable<GraphNodeId>,
): readonly GraphEdgeSpec[] {
    let result = edges;
    for (const id of absentIds) result = spliceOut(result, id);
    return result;
}

function registerRole(
    roles: Map<GraphNodeRole, GraphNodeId | GraphNodeId[]>,
    role: GraphNodeRole,
    nodeId: GraphNodeId,
): void {
    const existing = roles.get(role);
    if (existing === undefined) {
        roles.set(role, nodeId);
        return;
    }
    if (Array.isArray(existing)) {
        existing.push(nodeId);
        return;
    }
    roles.set(role, [existing, nodeId]);
}

/**
 * Compile a declarative AudioGraphConfig into Web Audio nodes and connections.
 * Connection order follows the edges array — deterministic for testing.
 *
 * The context is a `BaseAudioContext`, not an `AudioContext`: the offline
 * render path (`compileOfflineGraph`) compiles the *same* patch into an
 * `OfflineAudioContext`, which is what keeps freeze / stems / preview on one
 * compiler instead of a second, quietly diverging one.
 */
export function compileAudioGraph(
    context: BaseAudioContext,
    config: AudioGraphConfig,
    options: CompileGraphOptions = {},
): CompiledAudioGraph {
    assertSafeGraphCycles(config);
    const resolved = { ...DEFAULT_OPTIONS, ...options };

    if (resolved.validate) {
        const validation = validateGraph(config);
        if (!validation.valid) {
            const detail = validation.issues.map((issue) => issue.message).join('; ');
            throw new Error(`AudioGraph compile failed: ${detail}`);
        }
    }

    const nodes = new Map<GraphNodeId, AudioNode>();
    const ports = new Map<GraphNodeId, GraphPortPair>();
    const sendGains = new Map<string, GainNode>();
    const analysers = new Map<GraphNodeId, AnalyserNode>();
    const roles = new Map<GraphNodeRole, GraphNodeId | GraphNodeId[]>();
    const connectionLog: GraphConnectionRecord[] = [];
    const required = requiredStrips(config);

    for (const spec of config.nodes) {
        const node = createNode(context, spec, resolved, analysers, ports, required);
        if (node) {
            nodes.set(spec.id, node);
            if (!ports.has(spec.id)) {
                ports.set(spec.id, { input: node, output: node });
            }
            if (spec.role) {
                registerRole(roles, spec.role, spec.id);
            }
        }
    }

    const present = new Set(nodes.keys());
    const absent = config.nodes
        .map((spec) => spec.id)
        .filter((id) => !present.has(id) && id !== 'destination');
    // The limiter's edges may outlive its spec in a hand-cut subgraph.
    for (const hostStage of ['masterPcf', 'masterLimiter']) {
        if (!present.has(hostStage) && !absent.includes(hostStage)) absent.push(hostStage);
    }
    const edges = bridgeAbsentNodes(config.edges, absent);
    const absentStrips = new Set(
        config.nodes.filter((spec) => spec.factory === 'channelStrip' && !present.has(spec.id)).map((spec) => spec.id),
    );

    for (const edge of edges) {
        const fromPort = ports.get(edge.from);
        const toPort = ports.get(edge.to);
        const fromNode = fromPort?.output ?? nodes.get(edge.from);
        const toNode =
            toPort?.input ??
            nodes.get(edge.to) ??
            (edge.to === 'destination' ? context.destination : undefined);
        if (!fromNode || !toNode) {
            throw new Error(
                `AudioGraph compile failed: missing node for edge ${edge.from} → ${edge.to}`,
            );
        }
        if (edge.gain !== undefined && edge.gain !== 1) {
            // Web Audio connections carry no level, so a send amount becomes an
            // implicit GainNode. It is kept in `sendGains` so the patch bay can
            // ride the fader without recompiling the graph.
            const send = context.createGain();
            send.gain.setValueAtTime(edge.gain, context.currentTime);
            fromNode.connect(send);
            send.connect(toNode);
            sendGains.set(edgeKey(edge.from, edge.to), send);
        } else {
            fromNode.connect(toNode);
        }
        connectionLog.push({
            from: edge.from,
            to: edge.to,
            order: connectionLog.length,
        });
    }

    return {
        configId: config.id,
        configName: config.name,
        nodes,
        ports,
        analysers,
        roles,
        connectionLog,
        sendGains,
        absentStrips,
        getNode<T extends AudioNode = AudioNode>(id: GraphNodeId): T {
            const node = nodes.get(id);
            if (!node) {
                throw new Error(`AudioGraph node not found: ${id}`);
            }
            return node as T;
        },
        getPort(id: GraphNodeId): GraphPortPair {
            const pair = ports.get(id);
            if (!pair) {
                throw new Error(`AudioGraph port not found: ${id}`);
            }
            return pair;
        },
        getRoleNode(role: GraphNodeRole): AudioNode | undefined {
            const entry = roles.get(role);
            if (!entry) return undefined;
            const id = Array.isArray(entry) ? entry[0] : entry;
            return nodes.get(id);
        },
        getRoleNodes(role: GraphNodeRole): AudioNode[] {
            const entry = roles.get(role);
            if (!entry) return [];
            const ids = Array.isArray(entry) ? entry : [entry];
            return ids.map((nodeId) => nodes.get(nodeId)).filter((n): n is AudioNode => n !== undefined);
        },
    };
}

/** Add a strip that was left out to a compiled graph's tables. Its cables are `PatchController`'s to move. */
export function insertStrip(compiled: CompiledAudioGraph, id: GraphNodeId, strip: ChannelStrip): void {
    // The maps this module built; read-only to everyone else.
    (compiled.nodes as Map<GraphNodeId, AudioNode>).set(id, strip.output);
    (compiled.ports as Map<GraphNodeId, GraphPortPair>).set(id, { input: strip.input, output: strip.output, strip });
    (compiled.absentStrips as Set<GraphNodeId>).delete(id);
}

/** Undo of {@link insertStrip}: the strip is no node of the graph any more. */
export function removeStrip(compiled: CompiledAudioGraph, id: GraphNodeId): void {
    (compiled.nodes as Map<GraphNodeId, AudioNode>).delete(id);
    (compiled.ports as Map<GraphNodeId, GraphPortPair>).delete(id);
    (compiled.absentStrips as Set<GraphNodeId>).add(id);
}

/** Extract in-series master chain connections from a compiled graph log. */
export function extractMasterChainConnections(
    log: readonly GraphConnectionRecord[],
): Array<{ from: string; to: string }> {
    const masterIds = new Set([
        'masterPcf',
        'masterLimiter',
        'masterSaturation',
        'bassSidechainEQ',
        'sidechainGain',
        'masterCompressor',
        'masterGain',
        'masterPanner',
        'destination',
    ]);
    return log
        .filter((c) => masterIds.has(c.from) && masterIds.has(c.to))
        .map(({ from, to }) => ({ from, to }));
}
