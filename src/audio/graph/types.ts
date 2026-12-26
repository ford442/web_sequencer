/**
 * Declarative AudioGraph model (Phase 1).
 * Describes node topology and roles without UI — compiled into Web Audio connections.
 */

import type { Eq4Settings, MixTrackKey } from '@/types/song';

export type GraphNodeId = string;

/** Semantic roles used by playback code to find entry/exit points. */
export type GraphNodeRole =
    | 'masterFxInput'
    | 'masterDryInput'
    | 'masterOutput'
    | 'masterLimiter'
    | 'masterPcf'
    | 'trackBus'
    | 'trackAnalyser'
    | 'auxReturn'
    | 'choirBus'
    | 'internal'
    | 'instrumentSource'
    | 'trackInsert'
    | 'masterInsert'
    | 'auxSend';

export type GraphNodeFactory =
    | 'waveShaper'
    | 'biquadFilter'
    | 'dynamicsCompressor'
    | 'gain'
    | 'stereoPanner'
    | 'analyser'
    | 'convolver'
    | 'delay'
    | 'trackMonitor'
    | 'masterLimiter'
    // ReBirth-style Pattern Controlled Filter on the master bus (`PcfEffect`).
    // Host-supplied like the limiter; bridged when the host supplies none.
    | 'masterPcf'
    // A PCF the user places in the patch bay (any voice or bus through it).
    // Host-supplied like `masterPcf`; bridged when the host supplies none.
    | 'pcf'
    | 'destination'
    | 'wamInstrumentSlot'
    | 'wamTrackInsert'
    | 'wamMasterInsert'
    | 'wamSendReturn'
    // First-party engines (Phase C). Each compiles to an `EngineVoiceSocket`:
    // a port pair the engine's worklet output attaches to once it has booted,
    // so the engine is a node in the patch rather than hard-wired lifecycle code.
    | 'open303Voice'
    | 'prophecyVoice'
    | 'macroVoice'
    | 'drumkitVoice'
    | 'samplerVoice'
    | 'harmonizerBus'
    // One per audio track (#1629): the audio clip player's output for that track.
    | 'audioTrackVoice'
    // The mixer (#1796): a four-band EQ, and one channel's strip. A neutral
    // strip is left out of the compiled graph (`channelStrips.ts`).
    | 'eq4'
    | 'channelStrip';

export interface BiquadFilterConfig {
    type: BiquadFilterType;
    frequency?: number;
    Q?: number;
    gain?: number;
    /**
     * Low-pass only: `rbj` (the browser biquad, default) or `openrb` (ReBirth's
     * PCF low-pass from the optional openrb338.wasm). See `lowpassMode.ts`.
     */
    filterMode?: import('./lowpassMode').LowpassFilterMode;
}

/**
 * A PCF node's settings (`pcf`, and `filterMode` on `masterPcf`). Knob values
 * are 0–127 like ReBirth's and `PcfEffect`'s. See `src/audio/pcf/pcfInsert.ts`.
 *
 * The master PCF stores only `filterMode` here: its knobs and pattern belong
 * to the song (`pcfFilter`), which loads them on every song load.
 */
export interface PcfNodeConfig {
    enabled?: boolean;
    filterType?: 'lp' | 'bp' | 'hp';
    cutoff?: number;
    resonance?: number;
    envAmount?: number;
    decay?: number;
    /** 0–127 per step, up to 32 steps; steps with the transport. */
    pattern?: number[];
    /** Also play the song's master `pcf*` automation lanes. */
    followMasterLanes?: boolean;
    /** `rbj`: the pattern PCF. `openrb`: ReBirth's PCF low-pass (static). */
    filterMode?: import('./lowpassMode').LowpassFilterMode;
}

export interface DynamicsCompressorConfig {
    threshold?: number;
    knee?: number;
    ratio?: number;
    attack?: number;
    release?: number;
}

export interface WaveShaperConfig {
    drive?: number;
    oversample?: OverSampleType;
}

export interface GainConfig {
    gain?: number;
}

export interface StereoPannerConfig {
    pan?: number;
}

export interface AnalyserConfig {
    fftSize?: number;
    smoothingTimeConstant?: number;
}

export interface ConvolverConfig {
    /** Reverb preset key — resolved at compile time via impulse factory. */
    reverbPreset?: 'room' | 'plate' | 'hall';
}

export interface DelayConfig {
    maxDelayTime?: number;
    delayTime?: number;
}

export interface TrackMonitorConfig {
    busGain?: number;
    analyserFftSize?: number;
    analyserSmoothing?: number;
}

/**
 * Which instance of an engine a voice node stands for. The engine attaches
 * itself to the node whose factory + `voice` match (see `engineVoices.ts`).
 */
export interface EngineVoiceConfig {
    voice?: string;
}

/** `channelStrip`: the mixer channel whose settings (`SavedSongData.mixer`) it plays. */
export interface ChannelStripConfig {
    track: MixTrackKey;
    /** Audio also enters from outside the patch; while the strip is left out it goes to this node. */
    entry?: GraphNodeId;
}

export type GraphNodeConfig =
    | BiquadFilterConfig
    | DynamicsCompressorConfig
    | WaveShaperConfig
    | GainConfig
    | StereoPannerConfig
    | AnalyserConfig
    | ConvolverConfig
    | DelayConfig
    | TrackMonitorConfig
    | EngineVoiceConfig
    | PcfNodeConfig
    | Partial<Eq4Settings>
    | ChannelStripConfig
    | Record<string, never>;

export interface GraphNodeSpec {
    id: GraphNodeId;
    factory: GraphNodeFactory;
    role?: GraphNodeRole;
    config?: GraphNodeConfig;
    /** Human-readable name for the patch bay. Falls back to the id. */
    label?: string;
    /**
     * Fixed nodes belong to the preset's skeleton — the patch bay refuses to
     * delete them, because playback code resolves them by role or by id.
     * Nodes the user adds are omitted (undefined = user-owned).
     */
    fixed?: boolean;
    /** Editor placement, persisted so a patch looks the same when reopened. */
    position?: { x: number; y: number };
}

export interface GraphEdgeSpec {
    from: GraphNodeId;
    to: GraphNodeId;
    /**
     * Send amount, linear 0…1. When present (and not exactly 1) the compiler
     * inserts an implicit GainNode between the two nodes — Web Audio
     * connections themselves carry no level.
     */
    gain?: number;
    /**
     * Marks an edge that intentionally closes a loop (the global delay's
     * feedback path). Cycle detection walks the graph with these edges removed;
     * without the flag the classic topology would be rejected as cyclic.
     */
    feedback?: boolean;
}

export interface AudioGraphConfig {
    id: string;
    name: string;
    nodes: GraphNodeSpec[];
    edges: GraphEdgeSpec[];
    /**
     * Preset this graph was derived from, carried through user edits so the UI
     * can show "Classic Electribe (modified)" and offer a revert.
     */
    presetId?: string;
}

export interface GraphConnectionRecord {
    from: GraphNodeId;
    to: GraphNodeId;
    order: number;
}

/** Dual-port pair so inserts have a distinct input and output. */
export interface GraphPortPair {
    input: AudioNode;
    output: AudioNode;
    wamSlot?: import('../wam/WamSlotPorts').WamSlotPorts;
    /** Present on first-party engine nodes (`open303Voice`, `drumkitVoice`, …). */
    engineSocket?: import('./engineVoices').EngineVoiceSocket;
    /** Present on low-pass nodes that take a filter mode (`isModalLowpass`). */
    lowpass?: import('./lowpassMode').LowpassModeSwitch;
    /** Present on PCF nodes (`pcf`, `masterPcf`) whose host built a `PcfInsert`. */
    pcf?: import('../pcf/pcfInsert').PcfInsert;
    /** Present on `channelStrip` nodes that are in the audio graph. */
    strip?: import('../mixer/ChannelStrip').ChannelStrip;
}

export interface CompiledAudioGraph {
    configId: string;
    configName: string;
    nodes: ReadonlyMap<GraphNodeId, AudioNode>;
    /** Incoming/outgoing ports. Simple nodes have input === output. */
    ports: ReadonlyMap<GraphNodeId, GraphPortPair>;
    /** Passive analyser taps keyed by graph node id (trackMonitor nodes). */
    analysers: ReadonlyMap<GraphNodeId, AnalyserNode>;
    roles: ReadonlyMap<GraphNodeRole, GraphNodeId | GraphNodeId[]>;
    connectionLog: readonly GraphConnectionRecord[];
    /**
     * Implicit send-level GainNodes, keyed `${from}→${to}`. The patch bay
     * adjusts send amounts through these without recompiling the graph.
     */
    sendGains: ReadonlyMap<string, GainNode>;
    /** Neutral channel strips that were left out, their cables spliced. */
    absentStrips: ReadonlySet<GraphNodeId>;
    getNode<T extends AudioNode = AudioNode>(id: GraphNodeId): T;
    getPort(id: GraphNodeId): GraphPortPair;
    getRoleNode(role: GraphNodeRole): AudioNode | undefined;
    getRoleNodes(role: GraphNodeRole): AudioNode[];
}
