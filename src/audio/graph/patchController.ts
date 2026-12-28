/**
 * Live patch controller — the bridge between the declarative config the patch
 * bay edits and the Web Audio nodes that are already running.
 *
 * Edge edits (connect, disconnect, send level) are applied incrementally to the
 * live graph: `connect`/`disconnect` are cheap and glitch-free, so the user
 * hears a new send immediately without a rebuild. Node add/remove changes the
 * node set, which cannot be patched safely while audio is flowing — those are
 * staged into the config and reported as `requiresRebuild`, so the caller can
 * decide when to recompile (today: next engine start).
 *
 * The controller is the single writer of the config. Everything else — the UI,
 * autosave — reads through it.
 */

import { bridgeAbsentNodes, compileAudioGraph, insertStrip, removeStrip, type ChannelStripProvider } from './compileGraph';
import { requiredStrips, stripConfigOf } from './channelStrips';
import {
    addConnection,
    addNode,
    edgeKey,
    findEdge,
    removeConnection,
    removeNode,
    setConnectionGain,
    setLowpassMode,
    setNodePosition,
    setPcfNodeConfig,
    isPcfNode,
    validateGraph,
    type GraphValidationIssue,
} from './graphOps';
import {
    OPENRB_UNAVAILABLE_REASON,
    isModalLowpass,
    normalizeLowpassMode,
    type LowpassFilterMode,
    type LowpassModeStatus,
} from './lowpassMode';
import { graphsEqual, serializeAudioGraph, upgradeGraph, type SerializedAudioGraph } from './graphSerialization';
import {
    normalizePcfNodeConfig,
    type PcfNodeEdit,
    type PcfNodeState,
} from '../pcf/pcfNodeConfig';
import type {
    AudioGraphConfig,
    BiquadFilterConfig,
    CompiledAudioGraph,
    GraphEdgeSpec,
    GraphNodeId,
    GraphNodeSpec,
} from './types';

export interface PatchEditOutcome {
    ok: boolean;
    /** Why the edit was refused, for display next to the offending cable. */
    rejected?: GraphValidationIssue;
    /** True when the change needs an engine rebuild to be heard. */
    requiresRebuild?: boolean;
    /** For a low-pass mode edit: what is audible now. */
    lowpass?: LowpassModeStatus;
    /** For a PCF edit: the node as it is now. */
    pcf?: PcfNodeState;
}

export type PatchListener = (config: AudioGraphConfig) => void;

export class PatchController {
    private config: AudioGraphConfig;
    private readonly stockPreset: AudioGraphConfig;
    private compiled: CompiledAudioGraph | null;
    private context: AudioContext | null;
    private readonly listeners = new Set<PatchListener>();
    /** Send gains created after compilation, keyed like `CompiledAudioGraph.sendGains`. */
    private readonly liveSends = new Map<string, GainNode>();
    private pendingRebuild = false;
    /**
     * The cables of the running graph, strips included. Not `config.edges`: a
     * song load replaces those while the old patch plays on until a rebuild.
     */
    private liveEdges: readonly GraphEdgeSpec[] = [];
    private createStrip: ChannelStripProvider | null = null;

    constructor(config: AudioGraphConfig, stockPreset: AudioGraphConfig = config) {
        this.config = config;
        this.stockPreset = stockPreset;
        this.compiled = null;
        this.context = null;
    }

    /** Attach the controller to a compiled, running graph. */
    attach(context: AudioContext, compiled: CompiledAudioGraph): void {
        this.context = context;
        this.compiled = compiled;
        this.liveEdges = this.config.edges;
        this.liveSends.clear();
        for (const [key, node] of compiled.sendGains) this.liveSends.set(key, node);
        this.pendingRebuild = false;
    }

    /** Detach on engine dispose so stale nodes are never reconnected. */
    detach(): void {
        this.context = null;
        this.compiled = null;
        this.createStrip = null;
        this.liveEdges = [];
        this.liveSends.clear();
    }

    getConfig(): AudioGraphConfig {
        return this.config;
    }

    /** The cables of the running graph (empty without one); see `liveEdges`. */
    getLiveEdges(): readonly GraphEdgeSpec[] {
        return this.liveEdges;
    }

    /** True when the patch differs from the preset it started from. */
    isModified(): boolean {
        return !graphsEqual(this.config, this.stockPreset);
    }

    /** True when edits are staged that only a rebuild will make audible. */
    needsRebuild(): boolean {
        return this.pendingRebuild;
    }

    subscribe(listener: PatchListener): () => void {
        this.listeners.add(listener);
        listener(this.config);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private commit(config: AudioGraphConfig): void {
        this.config = config;
        for (const listener of this.listeners) listener(config);
    }

    /**
     * The live node a cable leaves from (`output`) or lands on (`input`). Dual-
     * port nodes — WAM2 slots, engine sockets — differ between the two.
     */
    private liveNode(id: GraphNodeId, side: 'input' | 'output'): AudioNode | undefined {
        if (!this.compiled) return undefined;
        if (id === 'destination') return this.context?.destination;
        const port = this.compiled.ports.get(id);
        if (port) return port[side];
        return this.compiled.nodes.get(id);
    }

    /**
     * Connect two nodes, optionally through a send level.
     *
     * The config is validated first (cycles are refused), then the live graph is
     * patched. If either node is missing from the running graph — a user node
     * added since the last compile — the edit is staged for the next rebuild
     * rather than silently doing nothing.
     */
    connect(from: GraphNodeId, to: GraphNodeId, gain?: number): PatchEditOutcome {
        const result = addConnection(this.config, from, to, gain === undefined ? {} : { gain });
        if (result.rejected) return { ok: false, rejected: result.rejected };

        const source = this.liveNode(from, 'output');
        const target = this.liveNode(to, 'input');
        // Flags are set before commit(): subscribers read `needsRebuild()` in
        // their callback, so it has to be final by the time they run.
        if (!source || !target) {
            this.pendingRebuild = true;
            this.commit(result.config);
            return { ok: true, requiresRebuild: true };
        }
        this.engageCabled([...this.liveEdges, { from, to }], from, to);
        this.commit(result.config);
        this.connectLive(from, to, gain);
        this.liveEdges = [...this.liveEdges, gain === undefined ? { from, to } : { from, to, gain }];
        return { ok: true };
    }

    private connectLive(from: GraphNodeId, to: GraphNodeId, gain?: number): void {
        const source = this.liveNode(from, 'output');
        const target = this.liveNode(to, 'input');
        if (!source || !target) return;
        if (gain !== undefined && gain !== 1 && this.context) {
            const send = this.context.createGain();
            send.gain.setValueAtTime(gain, this.context.currentTime);
            source.connect(send);
            send.connect(target);
            this.liveSends.set(edgeKey(from, to), send);
        } else {
            source.connect(target);
        }
    }

    /** False when the pair was never connected (Web Audio throws). */
    private disconnectLive(from: GraphNodeId, to: GraphNodeId): boolean {
        const source = this.liveNode(from, 'output');
        const target = this.liveNode(to, 'input');
        const key = edgeKey(from, to);
        const send = this.liveSends.get(key);
        try {
            if (send) {
                source?.disconnect(send);
                send.disconnect();
                this.liveSends.delete(key);
            } else if (source && target) {
                source.disconnect(target);
            }
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Put a neutral channel strip that was left out into the running graph:
     * its spliced cables are replaced by the strip and the cables the patch
     * says it has. Built by the compile's strip provider. False when there is
     * nothing to do (no engine, not a strip, already in).
     */
    engageStrip(id: GraphNodeId): boolean {
        const { compiled, context, createStrip } = this;
        if (!compiled || !context || !createStrip || !compiled.absentStrips.has(id)) return false;
        const node = this.config.nodes.find((candidate) => candidate.id === id);
        const config = node && stripConfigOf(node);
        const strip = config && createStrip(context, { nodeId: id, config, required: true });
        if (!strip) return false;

        const before = bridgeAbsentNodes(this.liveEdges, compiled.absentStrips);
        insertStrip(compiled, id, strip);
        const after = bridgeAbsentNodes(this.liveEdges, compiled.absentStrips);
        const keys = (edges: readonly GraphEdgeSpec[]) => new Set(edges.map((edge) => edgeKey(edge.from, edge.to)));
        const [had, has] = [keys(before), keys(after)];
        // The strip's way out first, so the only moment nothing passes is the swap itself.
        for (const edge of after) if (edge.from === id) this.connectLive(edge.from, edge.to, edge.gain);
        for (const edge of before) if (!has.has(edgeKey(edge.from, edge.to))) this.disconnectLive(edge.from, edge.to);
        for (const edge of after) {
            if (edge.from !== id && !had.has(edgeKey(edge.from, edge.to))) this.connectLive(edge.from, edge.to, edge.gain);
        }
        return true;
    }

    /**
     * Take a strip that has gone back to neutral out of the running graph and
     * run its cables past it, as {@link engageStrip} found them. The caller
     * waits until the strip's values have settled, so both routes pass the same
     * samples. False when it is not in, or the user's cabling needs it.
     *
     * A strip that audio also enters from outside the patch keeps its way out:
     * a one-shot already playing into it rings to its end.
     */
    disengageStrip(id: GraphNodeId): boolean {
        const { compiled, context } = this;
        const strip = compiled?.ports.get(id)?.strip;
        if (!compiled || !context || !strip) return false;
        const node = this.config.nodes.find((candidate) => candidate.id === id);
        const config = node && stripConfigOf(node);
        if (!config || requiredStrips({ nodes: this.config.nodes, edges: [...this.liveEdges] }).has(id)) return false;

        const before = bridgeAbsentNodes(this.liveEdges, compiled.absentStrips);
        const after = bridgeAbsentNodes(this.liveEdges, [...compiled.absentStrips, id]);
        const had = new Set(before.map((edge) => edgeKey(edge.from, edge.to)));
        for (const edge of before) if (edge.to === id) this.disconnectLive(edge.from, edge.to);
        for (const edge of after) if (!had.has(edgeKey(edge.from, edge.to))) this.connectLive(edge.from, edge.to, edge.gain);
        if (!config.entry) for (const edge of before) if (edge.from === id) this.disconnectLive(edge.from, edge.to);
        removeStrip(compiled, id);
        return true;
    }

    /** Before a cable edit: bring in every left-out strip it touches, or that `edges` cannot do without. */
    private engageCabled(edges: readonly GraphEdgeSpec[], from: GraphNodeId, to: GraphNodeId): void {
        const absent = this.compiled?.absentStrips;
        if (!absent || absent.size === 0) return;
        const required = requiredStrips({ nodes: this.config.nodes, edges: [...edges] });
        for (const id of [...absent]) if (id === from || id === to || required.has(id)) this.engageStrip(id);
    }

    /** Disconnect two nodes, tearing down the send gain if there was one. */
    disconnect(from: GraphNodeId, to: GraphNodeId): PatchEditOutcome {
        const existing = findEdge(this.config, from, to);
        if (!existing) {
            return {
                ok: false,
                rejected: {
                    code: 'unknown-node',
                    message: `No connection ${from} → ${to}`,
                    nodes: [from, to],
                },
            };
        }
        this.engageCabled(this.liveEdges, from, to);
        this.liveEdges = this.liveEdges.filter((edge) => edge.from !== from || edge.to !== to);
        // Never connected (e.g. the edit was staged for a rebuild): only the
        // config changes.
        if (!this.disconnectLive(from, to)) this.pendingRebuild = true;
        // Listeners last: the mixer reopens a send this cable had looped.
        this.commit(removeConnection(this.config, from, to));
        return { ok: true };
    }

    /**
     * Ride a send level. When the edge had no gain node (level 1), changing it
     * needs the node inserted, which cannot be done without briefly rewiring —
     * so that case is staged for the next rebuild.
     */
    setSendLevel(from: GraphNodeId, to: GraphNodeId, gain: number): PatchEditOutcome {
        const existing = findEdge(this.config, from, to);
        if (!existing) {
            return {
                ok: false,
                rejected: {
                    code: 'unknown-node',
                    message: `No connection ${from} → ${to}`,
                    nodes: [from, to],
                },
            };
        }
        const safe = Number.isFinite(gain) ? Math.max(0, gain) : 1;
        this.engageCabled(this.liveEdges, from, to);
        const send = this.liveSends.get(edgeKey(from, to));
        if (!send || !this.context) this.pendingRebuild = true;
        this.commit(setConnectionGain(this.config, from, to, safe));
        if (send) {
            this.liveEdges = this.liveEdges.map((edge) => (edge.from === from && edge.to === to ? { ...edge, gain: safe } : edge));
        }

        if (send && this.context) {
            // Short ramp rather than a step: a fader jump on a live send clicks.
            const now = this.context.currentTime;
            send.gain.cancelScheduledValues(now);
            send.gain.setValueAtTime(send.gain.value, now);
            send.gain.linearRampToValueAtTime(safe, now + 0.02);
            return { ok: true };
        }

        return { ok: true, requiresRebuild: true };
    }

    /** Add a node. Always requires a rebuild before it processes audio. */
    addNode(node: GraphNodeSpec): PatchEditOutcome {
        const result = addNode(this.config, node);
        if (result.rejected) return { ok: false, rejected: result.rejected };
        this.pendingRebuild = true;
        this.commit(result.config);
        return { ok: true, requiresRebuild: true };
    }

    /** Remove a user node and its cables. Fixed preset nodes are refused. */
    removeNode(id: GraphNodeId): PatchEditOutcome {
        const result = removeNode(this.config, id);
        if (result.rejected) return { ok: false, rejected: result.rejected };
        this.pendingRebuild = true;
        this.commit(result.config);
        return { ok: true, requiresRebuild: true };
    }

    /**
     * A/B a low-pass node between the RBJ biquad and openrb (ReBirth PCF). Live
     * — a 20 ms crossfade — when the node is in the running graph; staged for
     * the next rebuild when it was added since. The mode is saved either way,
     * so a song keeps `openrb` even on a build that cannot play it.
     */
    setLowpassMode(id: GraphNodeId, mode: LowpassFilterMode): PatchEditOutcome {
        const result = setLowpassMode(this.config, id, mode);
        if (result.rejected) return { ok: false, rejected: result.rejected };
        const lowpass = this.compiled?.ports.get(id)?.lowpass;
        if (!lowpass) this.pendingRebuild = true;
        this.commit(result.config);
        if (!lowpass) {
            return { ok: true, requiresRebuild: true, lowpass: this.lowpassStatus(id) ?? undefined };
        }
        return { ok: true, lowpass: lowpass.setMode(normalizeLowpassMode(mode)) };
    }

    /**
     * What a low-pass node asks for and what it plays. `null` for nodes that
     * take no mode. A node not in the running graph (no engine, or added since
     * the last compile) reports its saved mode with RBJ active.
     */
    lowpassStatus(id: GraphNodeId): LowpassModeStatus | null {
        const node = this.config.nodes.find((candidate) => candidate.id === id);
        if (!node || !isModalLowpass(node)) return null;
        const live = this.compiled?.ports.get(id)?.lowpass;
        if (live) return live.status();
        return {
            mode: normalizeLowpassMode((node.config as BiquadFilterConfig | undefined)?.filterMode),
            active: 'rbj',
            openrbAvailable: false,
            reason: this.compiled ? 'added since the engine started — restart to hear it' : OPENRB_UNAVAILABLE_REASON,
            bitExact: null,
        };
    }

    /**
     * Edit a PCF node — knobs, pattern, master-lane following, filter mode —
     * live when it is running.
     *
     * A placed PCF (`pcf`) saves every setting in the patch, and an edit made
     * before it is running is staged for the next rebuild. The master PCF saves
     * only its filter mode; its knobs and pattern act on the running PCF (and
     * mark it hand-edited, so song save keeps them as the song's `pcfFilter`),
     * and are refused when the master PCF is not running.
     */
    setPcf(id: GraphNodeId, edit: PcfNodeEdit): PatchEditOutcome {
        const result = setPcfNodeConfig(this.config, id, edit);
        if (result.rejected) return { ok: false, rejected: result.rejected };
        const node = this.config.nodes.find((candidate) => candidate.id === id);
        const live = this.compiled?.ports.get(id)?.pcf;
        const master = node?.factory === 'masterPcf';
        const { filterMode: _mode, ...songSettings } = edit;
        const touchesSong = Object.values(songSettings).some((value) => value !== undefined);
        if (master && touchesSong && !live) {
            return {
                ok: false,
                rejected: {
                    code: 'not-pcf',
                    message: 'The master PCF is not running (no audio engine, or its worklet did not load)',
                    nodes: [id],
                },
            };
        }
        if (!live) {
            this.pendingRebuild = true;
            this.commit(result.config);
            return { ok: true, requiresRebuild: true, pcf: this.pcfState(id) ?? undefined };
        }
        if (master && touchesSong) live.effect.markEdited();
        const pcf = live.edit(edit);
        // Committed even when the config is unchanged (master knobs live on the
        // running PCF), so subscribers re-read the node's state.
        this.commit(result.config);
        return { ok: true, pcf };
    }

    /**
     * A PCF node's settings and what it plays; `null` for other nodes. A node
     * that is not running reports its saved settings.
     */
    pcfState(id: GraphNodeId): PcfNodeState | null {
        const node = this.config.nodes.find((candidate) => candidate.id === id);
        if (!node || !isPcfNode(node)) return null;
        const live = this.compiled?.ports.get(id)?.pcf;
        if (live) return live.state();
        const saved = normalizePcfNodeConfig(node.config);
        const master = node.factory === 'masterPcf';
        const reason = !this.compiled
            ? 'audio engine not running'
            : master
              ? 'the PCF worklet did not load'
              : 'added since the engine started — restart to hear it';
        return {
            nodeId: id,
            master,
            live: false,
            knobs: {
                enabled: saved.enabled,
                filterType: saved.filterType,
                cutoff: saved.cutoff,
                resonance: saved.resonance,
                envAmount: saved.envAmount,
                decay: saved.decay,
            },
            pattern: saved.pattern,
            followMasterLanes: saved.followMasterLanes,
            mode: {
                mode: saved.filterMode,
                active: 'rbj',
                openrbAvailable: false,
                reason,
                bitExact: null,
            },
            reason,
        };
    }

    /** Cosmetic move in the editor canvas. */
    moveNode(id: GraphNodeId, position: { x: number; y: number }): void {
        this.commit(setNodePosition(this.config, id, position));
    }

    /** Replace the whole patch (preset switch, project load). Needs a rebuild. */
    replaceConfig(config: AudioGraphConfig): PatchEditOutcome {
        const validation = validateGraph(config);
        if (!validation.valid) {
            return { ok: false, rejected: validation.issues[0] };
        }
        this.pendingRebuild = true;
        this.commit(config);
        return { ok: true, requiresRebuild: true };
    }

    /** Snapshot for the song payload. */
    serialize(): SerializedAudioGraph {
        return serializeAudioGraph(this.config, this.isModified());
    }

    /**
     * Compile the current config against a context, e.g. after a rebuild.
     * Attaches the result so subsequent edits patch the new graph.
     */
    compile(context: AudioContext, options?: Parameters<typeof compileAudioGraph>[2]): CompiledAudioGraph {
        // Whatever put this config here (a preset switch, an older song), the
        // engines (and the master PCF and the mixer) need their nodes before they can attach.
        const upgraded = upgradeGraph(this.config);
        if (upgraded !== this.config) this.commit(upgraded);
        const compiled = compileAudioGraph(context, this.config, options);
        this.attach(context, compiled);
        this.createStrip = options?.createChannelStrip ?? null;
        return compiled;
    }
}
