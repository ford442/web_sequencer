import { log } from '@/utils/log';
import type { Open303Params, Open303Config } from './Open303Params';
import { DEFAULT_303_PARAMS } from './Open303Params';
import type { TB303ModelId } from './TB303Models';
import {
    isLiveHighFidModel,
    legacyEngine303ForModel,
    normalizeTB303Model,
    reportTB303ModelFallback,
    resolveRealtimeTB303Model,
    stockModelForFamily,
    tb303ModelFamily,
    type Engine303Family,
} from './TB303Models';
import { clampLiveOversample, type LiveHighFidOversample } from '../audio-worklets/liveHighFid303';
import type { HighFidCoefficients } from '../audio-worklets/liveHighFidCoefficients';
import { LiveHighFidVoiceControls, type LiveAbSettings } from './LiveHighFidAbPair';
import { engineDegradationStore } from '../stores/engineDegradationStore';
import { FallbackBassSynth } from './FallbackBassSynth';
import {
    engineTelemetry,
    loadHyphonWasmExportMap,
    logEngineFallback,
    resolvePublicAsset,
} from '../utils/engineTelemetry';
import { attachWorkletPerf } from '../utils/workletPerfBridge';
import {
    formatMissingWasmExports,
    OPEN303_REQUIRED_WASM_EXPORTS,
    open303ExportMapInsufficient,
    wasmExportNameSnapshot,
    type HyphonNativeArtifact,
} from '../audio-worklets/hyphonNativeImports';
import { hyphonNativeBackendName, resolveHyphonNativeArtifact } from './hyphonNativeVariant';
import { VoiceEventRoute } from '../audio/controlPlane/VoiceEventRoute';
import { OPEN303_PARAM_IDS } from '../audio-worklets/open303/shared';
import { loadWorkletModule } from '../audio/runtime/workletRegistry';
import { attachOpen303StatusListener } from './open303StatusListener';
import { Openrb338ModuleLink } from './Openrb338ModuleLink';
import { isOpenrb338Model, OPENRB338_REST_ARG, OPENRB338_SLIDE_ARG, OPENRB338_SLIDING_REST_ARG } from '../audio-worklets/openrb338';
import { open303Port } from '../shared/rt/open303Protocol';
// Open303 DSP lives inside hyphon_native (see emscripten/open303_wrapper.cpp,
// integrated in commit aa4fc93), built as a pthread and a single-threaded module;
// resolveHyphonNativeArtifact picks one per audio context.

/** Maximum milliseconds to wait for the Open303 worklet to signal readiness. */
const OPEN303_INIT_TIMEOUT_MS = 8000;

export class Open303Oscillator {
    private workletNode: AudioWorkletNode | null = null;
    private detachPerf: (() => void) | null = null;
    private gainNode: GainNode | null = null;
    private outputNode: GainNode | null = null;
    private fallbackSynth: FallbackBassSynth | null = null;
    private audioContext: AudioContext | null = null;

    private params: Open303Params = { ...DEFAULT_303_PARAMS };
    /** Persisted engine choice — applied once the worklet is ready. */
    private engine303: 'open303' | 'jc303' = 'open303';
    /** Persisted 303 voice/model choice — applied once the worklet is ready. */
    private model303: TB303ModelId = 'stock-open303';
    /**
     * Oversample factor for the live high-fid voice (Phase-L1). 1× is the
     * shipping default: 2× roughly doubles the audio-thread cost and is only
     * worth it on machines with headroom to spare.
     */
    private liveHighFidOversample: LiveHighFidOversample = 1;
    /**
     * Live A/B (Phase L2) + diode-ladder coefficients (Phase L3). Requests are
     * stored here; the crossfade gains and coefficient table are only created
     * once a live-highfid part actually needs them.
     */
    private readonly liveHighFid = new LiveHighFidVoiceControls(
        () => ({
            context: this.audioContext,
            worklet: this.workletNode,
            destination: this.gainNode,
            liveHighFidSelected: isLiveHighFidModel(this.model303) && !this.isFallback,
        }),
        (state) => {
            try { engineTelemetry.recordLiveAb(state); } catch { /* telemetry optional */ }
        },
    );
    /** Cleanup for the worklet status listener (live high-fid fallbacks). */
    private detachStatusListener: (() => void) | null = null;
    private readonly events = new VoiceEventRoute(); // notes, params, stops as records (#1497 P2)
    /** openrb338.wasm for this node, loaded on the first openrb voice (#1728). */
    private readonly openrb338 = new Openrb338ModuleLink();
    public isReady: boolean = false;
    public isFallback: boolean = false;

    /**
     * Triggers that arrived before the engine was up.
     *
     * `isReady` only turns true when the worklet reports ready or the JS fallback
     * is activated, and the fallback is only reached after worklet init fails —
     * up to OPEN303_INIT_TIMEOUT_MS per attempt. Notes the sequencer fires in that
     * window used to be discarded by a bare `if (!this.isReady) return;`: no queue,
     * no error, no telemetry. They are queued here and flushed on ready instead,
     * so a trigger is never lost in silence.
     */
    private pendingTriggers: Array<
        | { kind: 'on'; note: number; velocity: number }
        | { kind: 'off'; note: number }
    > = [];
    /** Bound on the pre-ready queue; past this we refuse loudly rather than grow. */
    private static readonly MAX_PENDING_TRIGGERS = 64;
    /** One refusal per overflow episode — the audio thread must not spam the log. */
    private pendingOverflowReported = false;

    /**
     * @param config `forceSingleThreaded` loads hyphon_native.st.wasm. Without it the
     *   single-threaded build is still chosen on WebKit and on pages that are not
     *   crossOriginIsolated; see resolveHyphonNativeArtifact.
     */
    async init(audioContext: AudioContext, workletUrl?: string, config?: Open303Config): Promise<boolean> {
        this.audioContext = audioContext;

        // Create nodes
        this.outputNode = audioContext.createGain();
        this.gainNode = audioContext.createGain();
        this.gainNode.gain.value = 1.0;
        this.gainNode.connect(this.outputNode);

        // Ensure AudioWorklet is supported and URL is provided
        if (audioContext.audioWorklet && workletUrl) {
            try {
                const { artifact, reason } = resolveHyphonNativeArtifact(audioContext, config);
                const wasmUrl = resolvePublicAsset(artifact.wasm);
                log.debug(`[Open303Oscillator] Fetching WASM: ${wasmUrl} (${artifact.threading}: ${reason})`);
                const wasmResponse = await fetch(wasmUrl);

                if (!wasmResponse.ok) {
                    logEngineFallback('open303', 'wasm-worklet', `${artifact.wasm} fetch HTTP ${wasmResponse.status} (${wasmUrl})`);
                    this.activateFallback();
                    return true;
                }

                const wasmBytes = await wasmResponse.arrayBuffer();
                log.debug(`[Open303Oscillator] Fetched ${wasmBytes.byteLength} bytes`);

                const exportMap = await this.fetchExportMap(wasmBytes, artifact);
                if (!exportMap) {
                    // The worklet would refuse this module by the same check —
                    // fall back now instead of after OPEN303_INIT_TIMEOUT_MS.
                    this.activateFallback();
                    return true;
                }
                return this._initWithWasmBytes(audioContext, workletUrl, wasmBytes, artifact, exportMap);

            } catch (e) {
                logEngineFallback('open303', 'wasm-worklet', 'init exception before worklet load', e);
                this.activateFallback();
                return true; // Return true so audio doesn't die
            }
        }

        logEngineFallback(
            'open303',
            'wasm-worklet',
            !audioContext.audioWorklet ? 'AudioWorklet unavailable' : 'worklet URL missing',
        );
        this.activateFallback();
        return true;
    }

    /**
     * Load the export map and check it resolves the open303 voice API against
     * the fetched module. Returns `null` when it does not: the worklet would
     * refuse the module by the same check (engineSession#tryInitialize), so the
     * caller falls back immediately rather than waiting out the init timeout.
     */
    private async fetchExportMap(
        wasmBytes: ArrayBuffer,
        artifact: HyphonNativeArtifact,
    ): Promise<Record<string, string> | null> {
        const map = await loadHyphonWasmExportMap(artifact.threading);
        const wasmModule = await WebAssembly.compile(wasmBytes);
        if (!open303ExportMapInsufficient(wasmModule, map)) return map;

        const rawExports = wasmExportNameSnapshot(wasmModule);
        const detail = Object.keys(map).length === 0
            ? `${artifact.exportMap} empty and glue parse found no exports ` +
              `(tried ${resolvePublicAsset(artifact.exportMap)} and ${resolvePublicAsset(artifact.glue)}). `
            : `export map did not resolve open303_* against WASM. `;
        logEngineFallback(
            'open303',
            'wasm-worklet',
            `${detail}${formatMissingWasmExports(rawExports, [...OPEN303_REQUIRED_WASM_EXPORTS])} ` +
            `— ${artifact.wasm} does not match this build (stale deploy?)`,
        );
        return null;
    }

    private async _initWithWasmBytes(
        audioContext: AudioContext,
        workletUrl: string,
        wasmBytes: ArrayBuffer,
        artifact: HyphonNativeArtifact,
        exportMap: Record<string, string> = {}
    ): Promise<boolean> {
        try {
            // Add the Worklet Module and create the node
            await loadWorkletModule(audioContext, workletUrl, 'open303-processor');

            this.workletNode = new AudioWorkletNode(audioContext, 'open303-processor', {
                // Output 0 is the voice (stereo). Output 1 is the live A/B
                // high-fid bus (Phase L2): unconnected and never written
                // unless A/B is engaged on a live-highfid part.
                numberOfOutputs: 2,
                outputChannelCount: [2, 2],
            });

            // Both profiles import their memory, so the import table cannot tell them
            // apart (WebAssembly.Module.imports() does not report `shared`). The
            // selection is authoritative: it decides shared vs plain memory and the
            // page floor from emscripten/wasm_memory_budget.json.
            const isThreaded = artifact.sharedMemory;
            const variant = artifact.threading;
            log.debug(`[Open303Oscillator] WASM variant: ${variant}`);

            open303Port(this.workletNode.port).postMessage({
                type: 'init-wasm',
                data: {
                    wasmBytes,
                    sampleRate: audioContext.sampleRate,
                    isThreaded,
                    variant,
                    memoryPages: artifact.minMemoryPages,
                    exportMap,
                    events: this.events.open(this.workletNode.port, { sampleRate: audioContext.sampleRate, sharedMemory: isThreaded, voiceRing: false }),
                }
            });

            // Connect and Listen (gainNode is always set before _initWithWasmBytes is reached)
            if (!this.gainNode) throw new Error('gainNode not initialized');
            this.workletNode.connect(this.gainNode);
            this.detachPerf = attachWorkletPerf(this.workletNode, 'open303');
            this.attachStatusListener(this.workletNode);

            // Wait for worklet to confirm initialization
            const initSuccess = await new Promise<boolean>((resolve) => {
                let readyReceived = false;
                this.workletNode!.port.onmessage = (e: MessageEvent<{ type?: string; error?: unknown; heap?: unknown }>) => {
                    if (e.data.type === 'ready') {
                        readyReceived = true;
                        try { engineTelemetry.recordHyphonNativeHeap(e.data.heap); } catch (_) {}
                        const backend = hyphonNativeBackendName(artifact.threading);
                        log.debug(`[Open303] Engine Fully Operational (${backend})`);
                        try { engineTelemetry.registerResolution('jc303', backend, 'worklet-ready'); } catch (_) {}
                        resolve(true);
                    } else if (e.data.type === 'error') {
                        const payload = e.data as { error?: unknown };
                        const errDetail =
                            typeof payload.error === 'string'
                                ? payload.error
                                : payload.error != null
                                  ? String(payload.error)
                                  : 'unknown worklet error';
                        logEngineFallback(
                            'open303',
                            'wasm-worklet',
                            `worklet init-wasm error: ${errDetail}`,
                        );
                        resolve(false);
                    }
                };
                
                // Timeout: OPEN303_INIT_TIMEOUT_MS — 1.2 MB WASM should compile in < 3s on modern devices.
                // 20s was excessively generous and caused the second 303 instance to time out
                // when the first one failed (both share a Promise.allSettled budget).
                setTimeout(() => {
                    if (!readyReceived) {
                        logEngineFallback('open303', 'wasm-worklet', `worklet ready timeout (${OPEN303_INIT_TIMEOUT_MS}ms)`);
                        resolve(false);
                    }
                }, OPEN303_INIT_TIMEOUT_MS);
            });

            if (!initSuccess) {
                logEngineFallback('open303', 'wasm-worklet', 'worklet never reached ready state');
                this.cleanupWorklet();
                this.activateFallback();
                return true; // Return true so audio doesn't die
            }

            this.isReady = true;
            this.isFallback = false;
            this.applyModel303();
            this.applyAllParameters();
            this.liveHighFid.pushCoefficients();
            this.liveHighFid.sync();
            this.flushPendingTriggers();
            try { engineTelemetry.registerResolution('open303', hyphonNativeBackendName(artifact.threading), `worklet-ready (${artifact.wasm})`); } catch (_) {}
            return true;

        } catch (e) {
            logEngineFallback('open303', 'wasm-worklet', 'AudioWorklet.addModule or node creation failed', e);
            this.activateFallback();
            return true;
        }
    }

    private activateFallback(): void {
        if (!this.audioContext || !this.outputNode) return;
        
        console.warn('[Open303] Activating FallbackBassSynth (JS voice)');
        try { engineTelemetry.registerResolution('open303', 'js', 'fallback-synth-active'); } catch (_) {}
        this.fallbackSynth = new FallbackBassSynth(this.audioContext);
        this.fallbackSynth.connect(this.outputNode);
        this.isReady = true;
        this.isFallback = true;
        
        // Apply current params to fallback
        this.fallbackSynth.setWaveform(this.params.waveform);
        this.fallbackSynth.setCutoff(this.params.cutoff);
        this.fallbackSynth.setResonance(this.params.resonance);
        this.fallbackSynth.setDecay(this.params.decay);
        this.fallbackSynth.setVolume(this.params.volume);

        this.flushPendingTriggers();
    }

    /** `slide`: legato into this note — only the openrb-338 voice glides on it (#1729). */
    noteOn(midiNote: number, velocity: number = 100, audioTime?: number, slide = false): void {
        if (!this.isReady) {
            this.queueTrigger({ kind: 'on', note: midiNote, velocity });
            return;
        }
        this.deliverNoteOn(midiNote, velocity, audioTime, slide);
    }

    private deliverNoteOn(midiNote: number, velocity: number, audioTime?: number, slide = false): void {
        if (this.isFallback && this.fallbackSynth) {
            const t0 = performance.now();
            this.fallbackSynth.noteOn(midiNote, velocity);
            const t1 = performance.now();
            try { engineTelemetry.recordLatency('jc303', t1 - t0); } catch (_) {}
        } else if (this.workletNode) {
            const t0 = performance.now();
            this.events.noteOn(midiNote, velocity, audioTime, slide ? OPENRB338_SLIDE_ARG : 0);
            const t1 = performance.now();
            try { engineTelemetry.recordLatency('jc303', t1 - t0); } catch (_) {}
        }
    }

    /**
     * A ReBirth rest step (an RBS import, divergence 2): `openrb303_rest` at
     * `audioTime`, its note-off at `offTime`. Sent only while this part's voice
     * is openrb-338 on the worklet; every other voice (and the fallback synth,
     * and a voice not up yet) plays nothing for a rest, as before. The worklet
     * drops it too if the voice it lands on is not openrb (a switch in flight,
     * or a module that failed to load). `slide`: a sliding rest (divergence 3). True when sent.
     */
    rest(midiNote: number, velocity: number, audioTime: number, offTime: number, slide = false): boolean {
        if (!this.isReady || this.isFallback || !this.workletNode) return false;
        if (!isOpenrb338Model(this.model303)) return false;
        const arg = slide ? OPENRB338_SLIDING_REST_ARG : OPENRB338_REST_ARG;
        this.events.noteOn(midiNote, velocity, audioTime, arg);
        this.events.noteOff(midiNote, offTime, arg);
        return true;
    }

    noteOff(midiNote: number, audioTime?: number): void {
        if (!this.isReady) {
            this.queueTrigger({ kind: 'off', note: midiNote });
            return;
        }
        this.deliverNoteOff(midiNote, audioTime);
    }

    private deliverNoteOff(midiNote: number, audioTime?: number): void {
        if (this.isFallback && this.fallbackSynth) {
            const t0 = performance.now();
            this.fallbackSynth.noteOff(midiNote);
            const t1 = performance.now();
            try { engineTelemetry.recordLatency('jc303', t1 - t0); } catch (_) {}
        } else if (this.workletNode) {
            const t0 = performance.now();
            this.events.noteOff(midiNote, audioTime);
            const t1 = performance.now();
            try { engineTelemetry.recordLatency('jc303', t1 - t0); } catch (_) {}
        }
    }

    /**
     * Transport stop / track mute: release what is sounding and cancel the
     * notes the worklet is still holding for their audioTime — a retrigger or
     * slide note scheduled before the stop would otherwise sound after it.
     */
    allNotesOff(): void {
        this.pendingTriggers = [];
        if (this.isFallback && this.fallbackSynth) {
            this.fallbackSynth.allNotesOff();
        } else if (this.workletNode) {
            this.events.stop(true);
        }
    }

    /** Hold a trigger that arrived before the engine was up, or refuse it visibly. */
    private queueTrigger(
        trigger: { kind: 'on'; note: number; velocity: number } | { kind: 'off'; note: number },
    ): void {
        if (this.pendingTriggers.length >= Open303Oscillator.MAX_PENDING_TRIGGERS) {
            if (!this.pendingOverflowReported) {
                this.pendingOverflowReported = true;
                logEngineFallback(
                    'open303',
                    'wasm-worklet',
                    `pre-ready trigger queue overflow (> ${Open303Oscillator.MAX_PENDING_TRIGGERS}); ` +
                    'dropping further notes until the engine reports ready',
                );
            }
            return;
        }
        this.pendingTriggers.push(trigger);
    }

    /**
     * Deliver everything queued while the engine was coming up.
     *
     * Queued notes carry no audioTime: the timestamps they were fired with are in
     * the past by the time the engine is ready, and scheduling into the past is
     * worse than playing them now.
     */
    private flushPendingTriggers(): void {
        if (this.pendingTriggers.length === 0) {
            this.pendingOverflowReported = false;
            return;
        }
        const queued = this.pendingTriggers;
        this.pendingTriggers = [];
        this.pendingOverflowReported = false;
        for (const trigger of queued) {
            if (trigger.kind === 'on') {
                this.deliverNoteOn(trigger.note, trigger.velocity);
            } else {
                this.deliverNoteOff(trigger.note);
            }
        }
    }

    setParam(func: string, value: number, audioTime?: number): void {
        if (this.isFallback && this.fallbackSynth) {
            // Map to fallback synth methods
            switch(func) {
                case 'setWaveform': this.fallbackSynth.setWaveform(value); break;
                case 'setCutoff': this.fallbackSynth.setCutoff(value); break;
                case 'setResonance': this.fallbackSynth.setResonance(value); break;
                case 'setDecay': this.fallbackSynth.setDecay(value); break;
                case 'setVolume': this.fallbackSynth.setVolume(value); break;
                // envMod, accent, filterMode not implemented in fallback
            }
        } else if (this.workletNode && OPEN303_PARAM_IDS[func] !== undefined) {
            this.events.param(OPEN303_PARAM_IDS[func], value, audioTime);
        }
    }

    /**
     * Switch the DSP engine used by this oscillator's AudioWorklet processor.
     *
     * 'open303' — custom synthesizer (default, open303_* API in hyphon_native.wasm)
     * 'jc303'   — authentic rosic::Open303 (jc303_* multi-instance API)
     *
     * The worklet will silently ignore the request when the requested engine is
     * not available in the loaded WASM build.
     */
    setEngine303(engine: 'open303' | 'jc303'): void {
        this.engine303 = engine;
        this.model303 = stockModelForFamily(engine);
        this.applyEngine303();
    }

    private applyEngine303(): void {
        if (!this.workletNode) return;
        open303Port(this.workletNode.port).postMessage({ type: 'set-engine', data: { engine: this.engine303 } });
        if (this.isReady) {
            // Params were routed to the previous engine — push them to the new one.
            this.applyAllParameters();
        }
    }

    /**
     * Select the 303 voice/model for this oscillator (see engines/TB303Models.ts).
     *
     * Unknown or not-yet-shipped models normalize to the stock voice of their
     * engine family. When the loaded WASM predates the model registry the
     * worklet falls back to plain engine-family switching, so stock voices
     * always work.
     */
    setModel303(model: TB303ModelId | string): void {
        const requested = typeof model === 'string' ? model.trim() : model;
        // Persist the catalog id when known; AudioWorklet only receives realtime-safe voices.
        const persisted = normalizeTB303Model(requested);
        const resolved = resolveRealtimeTB303Model(persisted, undefined, { reportFallback: false });
        if (requested && resolved !== requested) {
            reportTB303ModelFallback(
                requested,
                resolved,
                persisted !== requested
                    ? 'runtime apply'
                    : 'offline-only high-fid voice (realtime uses stock)',
                'open303-model',
            );
        }
        this.model303 = resolved;
        this.engine303 = legacyEngine303ForModel(this.model303);
        if (isLiveHighFidModel(this.model303)) {
            engineDegradationStore.resolve('live-highfid');
            try {
                engineTelemetry.recordLiveHighFid({
                    requested: this.model303,
                    active: true,
                    oversample: this.liveHighFidOversample,
                });
            } catch { /* telemetry optional */ }
        }
        this.applyModel303();
        this.liveHighFid.sync();
    }

    /**
     * Arm / blend live A/B (Phase L2). Engages only while this part plays
     * `live-highfid`; `audioTime` schedules a blend change (automation).
     */
    setLiveAb(settings: Partial<LiveAbSettings>, audioTime?: number): void {
        this.liveHighFid.setLiveAb(settings, audioTime);
    }

    setLiveAbMix(mix: number, audioTime?: number): void {
        this.liveHighFid.setLiveAb({ mix }, audioTime);
    }

    getLiveAb(): LiveAbSettings {
        return this.liveHighFid.liveAb;
    }

    /** Both buses are wired and the worklet renders stock + high-fid. */
    isLiveAbEngaged(): boolean {
        return this.liveHighFid.isAbEngaged;
    }

    /** Song-stored diode-ladder coefficients (Phase L3); `undefined` = canonical. */
    setHighFidCoefficients(coefficients: HighFidCoefficients | undefined): void {
        this.liveHighFid.setHighFidCoefficients(coefficients);
    }

    getHighFidCoefficients(): HighFidCoefficients | undefined {
        return this.liveHighFid.highFidCoefficients;
    }

    /**
     * Oversample factor for the live high-fid voice (1× default, 2× when the
     * CPU budget allows). Takes effect on the next model apply.
     */
    setLiveHighFidOversample(factor: number): void {
        this.liveHighFidOversample = clampLiveOversample(factor);
        if (isLiveHighFidModel(this.model303)) this.applyModel303();
    }

    /** Currently selected 303 voice/model. */
    getModel303(): TB303ModelId {
        return this.model303;
    }

    private applyModel303(): void {
        const node = this.workletNode;
        if (!node) return;
        // The worklet routes on engine family: `highfid` selects the live
        // diode-ladder voice, `openrb338` the optional GPL module — which the
        // node gets (or learns is missing) first, fetched only on first use.
        const family: Engine303Family = tb303ModelFamily(this.model303);
        if (family === 'openrb338' && !this.openrb338.hasPosted(node.port)) {
            this.openrb338.ensure(node.port, () => this.workletNode?.port ?? null, () => this.applyModel303());
            return;
        }
        open303Port(node.port).postMessage({
            type: 'set-303-model',
            // engine is included so the worklet can route correctly even when
            // the WASM build has no native model registry (pre-voices builds).
            data: {
                model: this.model303,
                engine: family,
                oversample: this.liveHighFidOversample,
            },
        });
        if (this.isReady) {
            // Params were routed to the previous engine — push them to the new one.
            this.applyAllParameters();
        }
    }

    // Explicit setters used by the application
    setWaveform(v: number, audioTime?: number) { this.params.waveform = v; this.setParam('setWaveform', v, audioTime); }
    setCutoff(v: number, audioTime?: number) { this.params.cutoff = v; this.setParam('setCutoff', v, audioTime); }
    setResonance(v: number, audioTime?: number) { this.params.resonance = v; this.setParam('setResonance', v, audioTime); }
    setFilterMode(v: number, audioTime?: number) { this.params.filterMode = v; this.setParam('setFilterMode', v, audioTime); }
    setDecay(v: number, audioTime?: number) { this.params.decay = v; this.setParam('setDecay', v, audioTime); }
    setEnvMod(v: number, audioTime?: number) { this.params.envMod = v; this.setParam('setEnvMod', v, audioTime); }
    setAccent(v: number, audioTime?: number) { this.params.accent = v; this.setParam('setAccent', v, audioTime); }
    setVolume(v: number, audioTime?: number) { this.params.volume = v; this.setParam('setVolume', v, audioTime); }

    // Helper to sync state
    private applyAllParameters() {
        this.setWaveform(this.params.waveform);
        this.setCutoff(this.params.cutoff);
        this.setResonance(this.params.resonance);
        this.setFilterMode(this.params.filterMode);
        this.setDecay(this.params.decay);
        this.setEnvMod(this.params.envMod);
        this.setAccent(this.params.accent);
        this.setVolume(this.params.volume);
    }

    connect(dest: AudioNode) {
        if (this.outputNode) this.outputNode.connect(dest);
    }

    /** The voice's output, for a monitor tap (e2e / agent capture). */
    get output(): AudioNode | null {
        return this.outputNode;
    }

    disconnect() {
        if (this.outputNode) this.outputNode.disconnect();
    }

    /** Status messages that outlive init (open303StatusListener.ts). */
    private attachStatusListener(node: AudioWorkletNode): void {
        this.detachStatusListener?.();
        this.detachStatusListener = attachOpen303StatusListener(node, {
            onLiveHighFidFallback: (reason, cpuPercent) => this.handleLiveHighFidFallback(reason, cpuPercent),
        });
    }

    /**
     * The worklet handed the live high-fid voice back to Stock Open303.
     * Mirror that on this side so the HUD, telemetry and any later param
     * pushes all agree on which path is actually audible.
     */
    private handleLiveHighFidFallback(reason: string, cpuPercent: number | null): void {
        const requested = this.model303;
        this.model303 = 'stock-open303';
        this.engine303 = 'open303';
        try {
            engineTelemetry.recordLiveHighFid({
                requested,
                active: false,
                reason,
                cpuPercent,
                oversample: this.liveHighFidOversample,
            });
        } catch { /* telemetry optional */ }
        try {
            engineDegradationStore.reportLiveHighFidFallback({ requested, reason, cpuPercent });
        } catch { /* store optional in tests */ }
        reportTB303ModelFallback(requested, 'stock-open303', reason, 'live-highfid');
        // A/B collapses to side A: output 0 (stock, untouched) goes straight
        // back to the part's gain, whatever the blend was.
        this.liveHighFid.sync();
    }

    private cleanupWorklet() {
        this.detachStatusListener?.();
        this.detachStatusListener = null;
        this.liveHighFid.detach();
        this.detachPerf?.();
        this.detachPerf = null;
        this.events.close();
        this.openrb338.detach();
        if (this.workletNode) {
            // hyphon_native is shared by every voice in the audio session: ask the
            // processor to destroy its handles before the port goes away.
            open303Port(this.workletNode.port).postMessage({ type: 'dispose' });
            this.workletNode.disconnect();
            this.workletNode.port.close();
            this.workletNode = null;
        }
    }

    // Public cleanup method for external disposal
    cleanup() {
        this.cleanupWorklet();
        if (this.gainNode) {
            this.gainNode.disconnect();
            this.gainNode = null;
        }
        if (this.outputNode) {
            this.outputNode.disconnect();
            this.outputNode = null;
        }
        if (this.fallbackSynth) {
            this.fallbackSynth.cleanup();
            this.fallbackSynth = null;
        }
        this.isReady = false;
        this.isFallback = false;
    }
}

