/**
 * The offline half of the patch bay (#1233).
 *
 * One function builds the `OfflineAudioContext` that freeze, stem export, XM
 * bounce and the AI song preview all render through. It compiles the *live*
 * `AudioGraphConfig` with `compileAudioGraph` — the same compiler the running
 * engine uses (#1038) — so "what you hear is what you bounce" holds by
 * construction rather than by two code paths agreeing to be similar.
 *
 * What it owns:
 *
 * - **Sample rate.** Resolved from the user policy (#1136), or from the rate
 *   the live `AudioContext` actually came up with when the policy says native.
 * - **Master loudness.** The limiter/meter worklet cannot be instantiated in a
 *   render that has already finished, so the identical DSP runs over the
 *   rendered mix at the same point in the chain (#1095).
 * - **Master PCF.** The `masterPcf` node (post-pan, pre-limiter) compiles to a
 *   fresh `PcfEffect` on the offline context when the caller passes
 *   `masterPcf` — the song's master PCF lanes pre-timed on the render clock
 *   (`resolveMasterPcfTimeline`) and its imported pattern PCF. Without it, or
 *   if the worklet cannot load, the node is bridged and the report says so.
 * - **Mixer strips.** The patch's `channelStrip` nodes render neutral here: the
 *   tracks arrive as one mix, so stems and previews apply each strip to its own
 *   track first (`mixer/renderStrip.ts`) and pass the sends in as `busBuffers`.
 *   A track freeze applies none, so a frozen track still plays through its strip.
 * - **WAM2 slots.** Bundled fixtures declare `offline: 'native'` and are
 *   mounted into the offline context. Everything else is `offline:
 *   'unsupported'` per ADR 0001: the slot is bypassed, the mix continues, and
 *   the reason is reported. No first-party engine is ever substituted.
 * - **Engine nodes.** `open303Voice`, `drumkitVoice`, … compile to the same
 *   sockets they do live. Nothing boots an engine offline: a renderer feeds a
 *   track's rendered audio into its engine node (`voiceBuffers`, or
 *   `engineVoice()` from a `schedule` callback), so the strip and every cable
 *   after it — inserts, sends — are the live ones. A socket nobody fed renders
 *   silence and is reported as `silent`, never stood in for.
 */

import { compileAudioGraph, type CompileGraphOptions } from '../graph/compileGraph';
import { CLASSIC_ELECTRIBE_GRAPH } from '../graph/defaultElectribeGraph';
import {
    findEngineVoice,
    listEngineVoices,
    type EngineVoiceFactory,
    type EngineVoiceSocket,
} from '../graph/engineVoices';
import { getActivePatchController } from '../graph/patchRegistry';
import type { AudioGraphConfig, CompiledAudioGraph, GraphNodeId } from '../graph/types';
import { applyMasterLoudnessOffline, type MasterLoudnessRenderResult } from '../loudness/offline';
import { loadLimiterSettings } from '../loudness/settings';
import type { LimiterSettings } from '../loudness/types';
import { resolveAllowlistedPackage } from '../wam/catalog';
import { createBundledPlugin } from '../wam/fixtures';
import { applyWamSlotsToGraph } from '../wam/applySlots';
import { getWamHost } from '../wam/WamHost';
import type { WamSlotPorts } from '../wam/WamSlotPorts';
import type {
    Wam2OfflineSupport,
    Wam2PackageDescriptor,
    Wam2Placement,
    Wam2Plugin,
    Wam2PluginInstanceState,
} from '../wam/types';
import type { Wam2SongPayload } from '../wam/persist';
import {
    getStoredSampleRatePref,
    type SampleRatePref,
} from '../../utils/audioContextPolicy';
import { createOfflineContext, resolveOfflineSpec } from './createOfflineContext';
import { createMasterPcf } from '../pcf/masterPcf';
import { createMasterPcfProvider, createPcfNodeProvider } from '../pcf/pcfInsert';
import { createOpenrbLowpassProvider } from '../openrb/openrbLowpassHost';
import type { PcfTimelineEvent } from '../../engines/PcfEffect';
import type { PcfSettings } from '../../importers/rbs/types';

/** Graph node factories that carry a WAM2 plugin. */
const WAM_FACTORIES = new Set([
    'wamInstrumentSlot',
    'wamTrackInsert',
    'wamMasterInsert',
    'wamSendReturn',
]);

/** Why a slot did not render, in words a badge can show verbatim. */
export type OfflineSlotSkipReason =
    | 'offline-unsupported'
    | 'not-allowlisted'
    | 'catalog-unavailable'
    | 'mount-failed'
    | 'no-plugin-in-slot';

export interface OfflineGraphSlotReport {
    /** Graph node id, which for a WAM2 slot is also its slot id. */
    nodeId: GraphNodeId;
    packageId: string | null;
    placement: Wam2Placement | null;
    offline: Wam2OfflineSupport;
    status: 'rendered' | 'bypassed';
    /** Present whenever `status` is `bypassed`. */
    reason?: OfflineSlotSkipReason;
    detail?: string;
}

export interface OfflineEngineVoiceReport {
    nodeId: GraphNodeId;
    factory: EngineVoiceFactory;
    voice: string | null;
    /**
     * `fed` — a renderer attached audio to the socket. `silent` — nothing did,
     * so the node rendered nothing (no engine is booted offline, and none is
     * substituted).
     */
    status: 'fed' | 'silent';
}

export interface OfflinePcfNodeReport {
    nodeId: GraphNodeId;
    status: 'rendered' | 'unavailable';
    stepping: boolean;
    lanes: boolean;
}

export interface OfflineGraphReport {
    /** Rate the render actually runs at. */
    sampleRate: number;
    sampleRatePref: SampleRatePref;
    /** Live `AudioContext.sampleRate` the caller recorded, when there was one. */
    liveSampleRate: number | null;
    patchId: string;
    patchName: string;
    /** Every WAM2 slot in the patch, rendered or bypassed. */
    slots: OfflineGraphSlotReport[];
    /**
     * The master PCF stage: `rendered` (a PCF ran in the chain), `unavailable`
     * (asked for, but the worklet failed to load — bridged), or `off` (not
     * asked for — bridged, as the stage is transparent on a song without PCF).
     */
    masterPcf: 'rendered' | 'unavailable' | 'off';
    /**
     * Every PCF the user placed in the patch: `rendered`, or `unavailable` (the
     * worklet failed; the node passed audio through, or was bridged). `stepping`
     * is whether its pattern moved (the render passed `masterPcf.tempo`), and
     * `lanes` whether it played the master lanes (`followMasterLanes`).
     */
    pcfNodes: OfflinePcfNodeReport[];
    /** Every first-party engine node in the patch, filled in by `render()`. */
    engineVoices: OfflineEngineVoiceReport[];
    /** Loudness readings, filled in by `render()`. */
    loudness: MasterLoudnessRenderResult | null;
}

export interface CompiledOfflineGraph {
    context: OfflineAudioContext;
    graph: CompiledAudioGraph;
    report: OfflineGraphReport;
    /** Where instruments enter the master FX chain (`masterFxInput`). */
    input: AudioNode;
    /** Post-FX entry used by drums / ambiance live (`masterDryInput`). */
    dryInput: AudioNode;
    /** WAM2 plugins actually mounted offline, so a caller can schedule notes. */
    slotPlugins: ReadonlyMap<GraphNodeId, Wam2Plugin>;
    /**
     * The socket a track's rendered audio enters through — the engine node the
     * live engine attaches to. Undefined when the patch has no such node.
     */
    engineVoice: (factory: EngineVoiceFactory, voice?: string | null) => EngineVoiceSocket | undefined;
    /** Render, then run the master loudness stage. Fills `report.loudness`. */
    render: () => Promise<AudioBuffer>;
}

export interface OfflineGraphLoudnessOptions {
    /** Override the persisted live limiter settings (tests, export presets). */
    settings?: Partial<LimiterSettings>;
    /** Skip the master loudness stage entirely (dry stem renders). */
    enabled?: boolean;
}

export interface OfflineMasterPcfOptions {
    /** From `resolveMasterPcfTimeline`, on the render clock. */
    timeline?: readonly PcfTimelineEvent[];
    /** An imported song's pattern PCF (`pcfFilterToPcfSettings(song.pcfFilter)`). */
    settings?: PcfSettings | null;
    /** Tempo the pattern PCF steps at; required for `settings` to move. */
    tempo?: number;
    /** Seconds of each step, for a song whose tempo changes (#1828): the pattern moves on these. */
    stepTimes?: readonly number[];
}

/** Whether `options` gives the PCF anything to do. */
export function masterPcfRequested(options: OfflineMasterPcfOptions | null | undefined): boolean {
    return !!options && ((options.timeline?.length ?? 0) > 0 || !!options.settings?.enabled);
}

export interface CompileOfflineGraphOptions {
    /** Render length. Rounded up to whole frames. */
    durationSeconds: number;
    /**
     * Patch to bounce. Defaults to the live patch from the patch registry, and
     * to Classic Electribe when the engine is not running.
     */
    patch?: AudioGraphConfig | null;
    /** Explicit rate; when omitted the user policy decides. */
    sampleRate?: number;
    sampleRatePref?: SampleRatePref;
    /** `AudioContext.sampleRate` of the running engine, for the `native` pref. */
    liveSampleRate?: number | null;
    /** Defaults to 2 — every consumer of this compiler bounces stereo. */
    channels?: number;
    /**
     * WAM2 slot state to reproduce offline. Defaults to the live host's song
     * state, so a freeze carries the inserts the user is hearing.
     */
    wam2?: Wam2SongPayload | null;
    loudness?: OfflineGraphLoudnessOptions;
    /**
     * Run the master PCF stage: the song's master PCF lanes as timed overrides
     * and/or its imported pattern PCF. Omit for a render with nothing for the
     * PCF to do — the stage is bridged, which is what a transparent PCF sounds like.
     */
    masterPcf?: OfflineMasterPcfOptions | null;
    /** Passed through to the shared compiler (reverb impulses, validation). */
    compile?: Pick<
        CompileGraphOptions,
        'createReverbImpulse' | 'validate' | 'useStereoPanner' | 'createEngineVoice' | 'createOpenrbLowpass'
    >;
    /** Injected by tests; production constructs a real `OfflineAudioContext`. */
    contextFactory?: (
        channels: number,
        length: number,
        sampleRate: number,
    ) => OfflineAudioContext;
    /** Injected by tests; production resolves through the WAM2 allowlist. */
    resolveDescriptor?: (packageId: string) => Promise<Wam2PackageDescriptor | null | undefined>;
}

function defaultContextFactory(
    channels: number,
    length: number,
    sampleRate: number,
): OfflineAudioContext {
    return createOfflineContext({ channels, length, sampleRate });
}

function channelsOf(buffer: AudioBuffer): Float32Array[] {
    const channels: Float32Array[] = [];
    for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
        channels.push(buffer.getChannelData(ch));
    }
    return channels;
}

/** The live patch, or the stock preset when the engine has not started. */
function resolveLivePatch(): AudioGraphConfig {
    try {
        return getActivePatchController()?.getConfig() ?? CLASSIC_ELECTRIBE_GRAPH;
    } catch {
        return CLASSIC_ELECTRIBE_GRAPH;
    }
}

function resolveLiveWam2State(): Wam2SongPayload | null {
    try {
        return getWamHost()?.exportSongState() ?? null;
    } catch {
        return null;
    }
}

/**
 * Splice slot nodes the patch does not already carry.
 *
 * The live patch usually holds them already (the host edits the same config),
 * but a patch loaded from a preset does not, and a bounce that silently
 * dropped an insert would be exactly the divergence this module exists to
 * remove.
 */
function withWamSlots(
    patch: AudioGraphConfig,
    payload: Wam2SongPayload | null,
): AudioGraphConfig {
    const instances = payload?.plugins ?? [];
    if (instances.length === 0) return patch;
    const missing = instances.filter(
        (instance) => !patch.nodes.some((node) => node.id === instance.slotId),
    );
    if (missing.length === 0) return patch;
    return applyWamSlotsToGraph(patch, missing);
}

async function describeSlot(
    packageId: string,
    resolveDescriptor: (id: string) => Promise<Wam2PackageDescriptor | null | undefined>,
): Promise<
    | { descriptor: Wam2PackageDescriptor }
    | { descriptor: null; reason: OfflineSlotSkipReason; detail: string }
> {
    try {
        const descriptor = await resolveDescriptor(packageId);
        if (!descriptor) {
            return {
                descriptor: null,
                reason: 'not-allowlisted',
                detail: `${packageId} is not in the WAM2 allowlist`,
            };
        }
        return { descriptor };
    } catch (error) {
        return {
            descriptor: null,
            reason: 'catalog-unavailable',
            detail: error instanceof Error ? error.message : String(error),
        };
    }
}

/**
 * Mount a first-party fixture into the offline context.
 *
 * The `Wam2Plugin` contract predates offline rendering and types its context as
 * `AudioContext`; a fixture only calls factory methods every `BaseAudioContext`
 * has. The cast is confined to this one call — nothing else here treats the
 * offline context as a live one.
 */
async function mountNativeSlot(
    context: OfflineAudioContext,
    ports: WamSlotPorts,
    instance: Wam2PluginInstanceState,
    descriptor: Wam2PackageDescriptor,
): Promise<Wam2Plugin> {
    const plugin = await createBundledPlugin(descriptor.id);
    await plugin.initialize(context as unknown as AudioContext);
    if (instance.placement === 'instrument') {
        ports.attachInstrument(plugin.audioNode);
    } else {
        ports.attachPlugin(plugin.audioNode);
    }
    for (const [paramId, value] of Object.entries(instance.paramState ?? {})) {
        plugin.setParam(paramId, value);
    }
    if (instance.pluginState !== undefined) {
        plugin.setState(instance.pluginState);
    }
    if (instance.bypass) ports.failSafeBypass();
    return plugin;
}

/**
 * Reproduce the live WAM2 slots in the offline graph.
 *
 * ADR 0001 is the whole rule here: a package is replayable offline only when it
 * says so *and* it is first-party. Anything else is bypassed with a reason —
 * never replaced by a stand-in that would make the bounce a lie.
 */
async function applyOfflineWamSlots(
    context: OfflineAudioContext,
    graph: CompiledAudioGraph,
    patch: AudioGraphConfig,
    payload: Wam2SongPayload | null,
    resolveDescriptor: (id: string) => Promise<Wam2PackageDescriptor | null | undefined>,
): Promise<{ reports: OfflineGraphSlotReport[]; plugins: Map<GraphNodeId, Wam2Plugin> }> {
    const reports: OfflineGraphSlotReport[] = [];
    const plugins = new Map<GraphNodeId, Wam2Plugin>();
    const instances = new Map<string, Wam2PluginInstanceState>();
    for (const instance of payload?.plugins ?? []) {
        instances.set(instance.slotId, instance);
    }

    for (const node of patch.nodes) {
        if (!WAM_FACTORIES.has(node.factory)) continue;
        const ports = graph.ports.get(node.id)?.wamSlot;
        const instance = instances.get(node.id);

        if (!instance) {
            ports?.failSafeBypass();
            reports.push({
                nodeId: node.id,
                packageId: null,
                placement: null,
                offline: 'unsupported',
                status: 'bypassed',
                reason: 'no-plugin-in-slot',
                detail: 'slot is empty in the saved WAM2 state',
            });
            continue;
        }

        const resolved = await describeSlot(instance.packageId, resolveDescriptor);
        if (!resolved.descriptor) {
            ports?.failSafeBypass();
            reports.push({
                nodeId: node.id,
                packageId: instance.packageId,
                placement: instance.placement,
                offline: 'unsupported',
                status: 'bypassed',
                reason: resolved.reason,
                detail: resolved.detail,
            });
            continue;
        }

        const descriptor = resolved.descriptor;
        // Belt and braces: `descriptorFromCatalogEntry` already refuses to grant
        // `native` to a community package, and this refuses to mount one even if
        // that ever regressed.
        const replayable = descriptor.offline === 'native' && descriptor.origin === 'bundled';
        if (!replayable || !ports) {
            ports?.failSafeBypass();
            reports.push({
                nodeId: node.id,
                packageId: instance.packageId,
                placement: instance.placement,
                offline: descriptor.offline,
                status: 'bypassed',
                reason: 'offline-unsupported',
                detail: `${descriptor.title} (${descriptor.id}) cannot be rendered offline`,
            });
            continue;
        }

        try {
            plugins.set(node.id, await mountNativeSlot(context, ports, instance, descriptor));
            reports.push({
                nodeId: node.id,
                packageId: instance.packageId,
                placement: instance.placement,
                offline: 'native',
                status: 'rendered',
            });
        } catch (error) {
            ports.failSafeBypass();
            reports.push({
                nodeId: node.id,
                packageId: instance.packageId,
                placement: instance.placement,
                offline: descriptor.offline,
                status: 'bypassed',
                reason: 'mount-failed',
                detail: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return { reports, plugins };
}

/**
 * Build the offline render context for the current patch.
 *
 * Nothing is scheduled and nothing is rendered: the caller connects its sources
 * to `input` (or `dryInput`) and then awaits `render()`.
 */
export async function compileOfflineGraph(
    options: CompileOfflineGraphOptions,
): Promise<CompiledOfflineGraph> {
    const sampleRatePref = options.sampleRatePref ?? getStoredSampleRatePref();
    const liveSampleRate = options.liveSampleRate ?? null;
    const { sampleRate, channels, length } = resolveOfflineSpec({
        sampleRate: options.sampleRate,
        sampleRatePref,
        liveSampleRate,
        channels: options.channels,
        durationSeconds: options.durationSeconds,
    });

    const basePatch = options.patch ?? resolveLivePatch();
    const wam2 = options.wam2 !== undefined ? options.wam2 : resolveLiveWam2State();
    const patch = withWamSlots(basePatch, wam2);

    const context = (options.contextFactory ?? defaultContextFactory)(
        channels,
        length,
        sampleRate,
    );

    const pcfOptions = options.masterPcf;
    const wantsPcf = masterPcfRequested(pcfOptions);
    const masterPcf = wantsPcf
        ? await createMasterPcf(context, {
              timeline: pcfOptions?.timeline,
              settings: pcfOptions?.settings ?? null,
              transport: pcfOptions?.settings?.enabled && pcfOptions.tempo
                  ? { playing: true, bpm: pcfOptions.tempo, stepTimes: pcfOptions.stepTimes }
                  : undefined,
          })
        : null;

    // Low-pass nodes in openrb mode render as they play live: the same opt-in
    // module, or the RBJ biquad when it is not loaded.
    const openrbLowpass = options.compile?.createOpenrbLowpass
        ? null
        : await createOpenrbLowpassProvider(context);

    // PCF nodes take the same openrb provider as low-pass nodes: openrb mode
    // renders as it plays live.
    const openrb = openrbLowpass ?? options.compile?.createOpenrbLowpass ?? null;
    // Placed PCFs step at the render's tempo and, when they follow the master
    // lanes, play the same pre-timed lanes as the master PCF.
    const pcfTempo = pcfOptions?.tempo;
    const pcfInits: Promise<void>[] = [];
    const pcfNodeOptions = new Map<GraphNodeId, { stepping: boolean; lanes: boolean }>();
    const graph = compileAudioGraph(context, patch, {
        ...options.compile,
        ...(openrbLowpass ? { createOpenrbLowpass: openrbLowpass } : {}),
        // The limiter is an AudioWorklet; offline it runs as DSP over the
        // rendered mix instead (see `render`), at the same point in the chain.
        createMasterLimiterNode: () => null,
        createMasterPcf: createMasterPcfProvider(masterPcf, { openrb }),
        createPcfNode: createPcfNodeProvider({
            openrb,
            pending: pcfInits,
            init: (request, config) => {
                const stepping = !!pcfTempo && config.enabled;
                const lanes = config.followMasterLanes && (pcfOptions?.timeline?.length ?? 0) > 0;
                pcfNodeOptions.set(request.nodeId, { stepping, lanes });
                return {
                    ...(stepping && pcfTempo ? { transport: { playing: true, bpm: pcfTempo, stepTimes: pcfOptions?.stepTimes } } : {}),
                    ...(lanes ? { timeline: pcfOptions?.timeline } : {}),
                };
            },
        }),
    });
    // The PCF nodes' worklets must be running before the first block.
    await Promise.all(pcfInits);
    const pcfNodes: OfflinePcfNodeReport[] = patch.nodes
        .filter((node) => node.factory === 'pcf')
        .map((node) => {
            const flags = pcfNodeOptions.get(node.id) ?? { stepping: false, lanes: false };
            const running = graph.ports.get(node.id)?.pcf?.effect.isInitialized === true;
            return { nodeId: node.id, status: running ? 'rendered' : 'unavailable', ...flags };
        });

    const { reports, plugins } = await applyOfflineWamSlots(
        context,
        graph,
        patch,
        wam2,
        options.resolveDescriptor ?? ((id) => resolveAllowlistedPackage(id)),
    );

    const report: OfflineGraphReport = {
        sampleRate,
        sampleRatePref,
        liveSampleRate,
        patchId: patch.id,
        patchName: patch.name,
        slots: reports,
        masterPcf: !wantsPcf ? 'off' : masterPcf && graph.nodes.has('masterPcf') ? 'rendered' : 'unavailable',
        pcfNodes,
        engineVoices: [],
        loudness: null,
    };

    const input = graph.getRoleNode('masterFxInput') ?? graph.nodes.get('masterSaturation');
    if (!input) {
        throw new Error(
            `Offline graph "${patch.id}" has no masterFxInput role — nothing can be bounced into it`,
        );
    }
    const dryInput = graph.getRoleNode('masterDryInput') ?? input;

    const render = async (): Promise<AudioBuffer> => {
        report.engineVoices = listEngineVoices(graph).map((socket) => ({
            nodeId: socket.nodeId,
            factory: socket.factory,
            voice: socket.voice,
            status: socket.isAttached ? 'fed' : 'silent',
        }));
        const rendered = await context.startRendering();
        if (options.loudness?.enabled === false) return rendered;
        report.loudness = applyMasterLoudnessOffline(
            channelsOf(rendered),
            rendered.sampleRate ?? sampleRate,
            options.loudness?.settings ?? loadLimiterSettings(),
        );
        return rendered;
    };

    const engineVoice = (factory: EngineVoiceFactory, voice: string | null = null) =>
        findEngineVoice(graph, factory, voice);

    return { context, graph, report, input, dryInput, slotPlugins: plugins, engineVoice, render };
}

export interface OfflineGraphRenderResult {
    buffer: AudioBuffer;
    report: OfflineGraphReport;
}

export interface RenderThroughOfflineGraphOptions extends CompileOfflineGraphOptions {
    /**
     * Schedule the sources. Called after the graph is compiled and before
     * rendering starts; `input` is the master FX entry point.
     */
    schedule: (compiled: CompiledOfflineGraph) => void | Promise<void>;
}

/** Compile, schedule, render — the call every consumer of this module makes. */
export async function renderThroughOfflineGraph(
    options: RenderThroughOfflineGraphOptions,
): Promise<OfflineGraphRenderResult> {
    const { schedule, ...compileOptions } = options;
    const compiled = await compileOfflineGraph(compileOptions);
    await schedule(compiled);
    const buffer = await compiled.render();
    return { buffer, report: compiled.report };
}

/** A rendered track that enters the patch at its engine node. */
export interface OfflineVoiceBuffer {
    buffer: AudioBuffer;
    factory: EngineVoiceFactory;
    voice?: string | null;
}

export interface BounceBuffersOptions extends CompileOfflineGraphOptions {
    /** Source buffers, all started at time 0 on the master FX input. */
    buffers: readonly AudioBuffer[];
    /**
     * Rendered tracks fed into their engine nodes instead, so the strip and any
     * insert or send cabled after that engine shape them as they do live. A
     * patch without the node takes the buffer on the master FX input, and the
     * report shows the socket as `silent`.
     */
    voiceBuffers?: readonly OfflineVoiceBuffer[];
    /**
     * Audio for the patch's aux nodes: what the mixer strips sent to the reverb
     * and the delay (`OfflineMixer.busBuffers`). A node the patch lacks is skipped.
     */
    busBuffers?: readonly { nodeId: GraphNodeId; buffer: AudioBuffer }[];
    /** Start each source at this offset instead of 0. */
    startTime?: number;
}

/**
 * Bounce already-rendered per-track buffers through the live patch's master
 * chain — how stem export builds its master stem and how a track freeze keeps
 * the master FX it was auditioned with.
 */
export async function bounceBuffersThroughOfflineGraph(
    options: BounceBuffersOptions,
): Promise<OfflineGraphRenderResult> {
    const { buffers, voiceBuffers = [], busBuffers = [], startTime = 0, ...rest } = options;
    return renderThroughOfflineGraph({
        ...rest,
        schedule: ({ context, graph, input, engineVoice }) => {
            for (const buffer of buffers) {
                const source = context.createBufferSource();
                source.buffer = buffer;
                source.connect(input);
                source.start(startTime);
            }
            for (const { nodeId, buffer } of busBuffers) {
                const bus = graph.nodes.get(nodeId);
                if (!bus) continue;
                const source = context.createBufferSource();
                source.buffer = buffer;
                source.connect(bus);
                source.start(startTime);
            }
            for (const entry of voiceBuffers) {
                const source = context.createBufferSource();
                source.buffer = entry.buffer;
                const socket = engineVoice(entry.factory, entry.voice ?? null);
                if (socket) socket.attach(source);
                else source.connect(input);
                source.start(startTime);
            }
        },
    });
}
