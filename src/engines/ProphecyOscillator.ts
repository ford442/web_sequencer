/**
 * ProphecyOscillator.ts
 *
 * TypeScript engine class for the Korg Prophecy formant synthesizer.
 * Communicates with the `prophecy-processor` AudioWorklet which drives
 * the `prophecy_*` C API inside hyphon_native.wasm. Notes, params and stops
 * are frame-stamped control-plane records on the part's EventBus route
 * (#1497 P2): written straight into the voice's own native ring on the
 * pthread profile once the worklet offers it, batched messages elsewhere.
 *
 * Usage:
 *   const osc = new ProphecyOscillator();
 *   await osc.init(audioContext, '/prophecy-processor.js');
 *   osc.connect(audioContext.destination);
 *   osc.noteOn(60, 100);
 */

import { log } from '@/utils/log';
import type { ProphecyParams } from './ProphecyParams';
import { ProphecyParam, DEFAULT_PROPHECY_PARAMS } from './ProphecyParams';

import {
    engineTelemetry,
    loadHyphonWasmExportMap,
    logEngineFallback,
    resolvePublicAsset,
} from '../utils/engineTelemetry';
import {
    formatMissingWasmExports,
    PROPHECY_REQUIRED_WASM_EXPORTS,
    prophecyExportMapInsufficient,
    wasmExportNameSnapshot,
    HYPHON_NATIVE_ARTIFACTS,
    type HyphonNativeArtifact,
} from '../audio-worklets/hyphonNativeImports';
import { hyphonNativeBackendName, resolveHyphonNativeArtifact } from './hyphonNativeVariant';
import { VoiceEventRoute } from '../audio/controlPlane/VoiceEventRoute';
import { loadWorkletModule } from '../audio/runtime/workletRegistry';

/** Milliseconds to wait for the Prophecy worklet to signal readiness. */
const PROPHECY_INIT_TIMEOUT_MS = 8000;

export class ProphecyOscillator {
    private workletNode:  AudioWorkletNode | null = null;
    private gainNode:     GainNode         | null = null;
    private outputNode:   GainNode         | null = null;

    /** Snapshot of the current parameter state — applied once the worklet is ready. */
    private params: ProphecyParams = { ...DEFAULT_PROPHECY_PARAMS };

    /** The worklet's control-plane route; closed while there is no worklet. */
    private readonly events = new VoiceEventRoute();

    public isReady: boolean = false;

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    /**
     * Initialize the engine.
     *
     * @param audioContext  The Web Audio context to attach to.
     * @param workletUrl    URL of the compiled `prophecy-processor.js` worklet module.
     * @returns             `true` when the worklet is ready; `false` on fatal failure.
     *
     * Prophecy shares the audio session's hyphon_native instance with the 303
     * voices, so it loads whichever profile (pthread / st) the context is bound to.
     */
    async init(audioContext: AudioContext, workletUrl: string): Promise<boolean> {
        this.outputNode = audioContext.createGain();
        this.gainNode   = audioContext.createGain();
        this.gainNode.gain.value = 1.0;
        this.gainNode.connect(this.outputNode);

        if (!audioContext.audioWorklet || !workletUrl) {
            logEngineFallback(
                'prophecy',
                'wasm-worklet',
                !audioContext.audioWorklet ? 'AudioWorklet unavailable' : 'worklet URL missing',
            );
            return false;
        }

        try {
            const { artifact, reason } = resolveHyphonNativeArtifact(audioContext);
            const wasmUrl = resolvePublicAsset(artifact.wasm);
            log.debug(`[ProphecyOscillator] Fetching WASM: ${wasmUrl} (${artifact.threading}: ${reason})`);
            const response = await fetch(wasmUrl);
            if (!response.ok) {
                logEngineFallback('prophecy', 'wasm-worklet', `${artifact.wasm} fetch HTTP ${response.status} (${wasmUrl})`);
                return false;
            }

            const wasmBytes = await response.arrayBuffer();
            log.debug(`[ProphecyOscillator] Fetched ${wasmBytes.byteLength} bytes`);

            const exportMap = await this.fetchExportMap(wasmBytes, artifact);
            // The worklet would refuse this module by the same check — fail now
            // instead of after PROPHECY_INIT_TIMEOUT_MS.
            if (!exportMap) return false;
            return this._initWithWasmBytes(audioContext, workletUrl, wasmBytes, exportMap, artifact);

        } catch (e) {
            logEngineFallback('prophecy', 'wasm-worklet', 'init exception before worklet load', e);
            return false;
        }
    }

    /**
     * Load the export map and check it resolves the prophecy voice API against
     * the fetched module. Returns `null` when it does not: the worklet would
     * refuse the module by the same check (prophecy-processor#initializeWasm).
     */
    private async fetchExportMap(
        wasmBytes: ArrayBuffer,
        artifact: HyphonNativeArtifact,
    ): Promise<Record<string, string> | null> {
        const map = await loadHyphonWasmExportMap(artifact.threading);
        const wasmModule = await WebAssembly.compile(wasmBytes);
        if (!prophecyExportMapInsufficient(wasmModule, map)) return map;

        const rawExports = wasmExportNameSnapshot(wasmModule);
        const detail = Object.keys(map).length === 0
            ? `${artifact.exportMap} empty and glue parse found no exports ` +
              `(tried ${resolvePublicAsset(artifact.exportMap)} and ${resolvePublicAsset(artifact.glue)}). `
            : `export map did not resolve prophecy_* against WASM. `;
        logEngineFallback(
            'prophecy',
            'wasm-worklet',
            `${detail}${formatMissingWasmExports(rawExports, [...PROPHECY_REQUIRED_WASM_EXPORTS])} ` +
            `— ${artifact.wasm} does not match this build (stale deploy?)`,
        );
        return null;
    }

    /**
     * Complete worklet initialisation given pre-fetched WASM bytes.
     * Extracted so the init path stays testable without a real network.
     */
    async _initWithWasmBytes(
        audioContext: AudioContext,
        workletUrl:   string,
        wasmBytes:    ArrayBuffer,
        exportMap:    Record<string, string> = {},
        artifact:     HyphonNativeArtifact = HYPHON_NATIVE_ARTIFACTS.pthread,
    ): Promise<boolean> {
        try {
            await loadWorkletModule(audioContext, workletUrl, 'prophecy-processor');

            this.workletNode = new AudioWorkletNode(audioContext, 'prophecy-processor', {
                outputChannelCount: [2],
            });

            // Both profiles import memory; the selection (not the import table,
            // which does not report `shared`) decides shared vs plain + page floor.
            log.debug(`[ProphecyOscillator] WASM variant: ${artifact.threading}`);

            // Records: batched messages until the worklet is ready, then — where
            // the profile shares memory — into the voice's own ring.
            const events = this.events.open(this.workletNode.port, {
                sampleRate: audioContext.sampleRate,
                sharedMemory: artifact.sharedMemory,
                voiceRing: true,
            });

            this.workletNode.port.postMessage({
                type: 'init-wasm',
                data: {
                    wasmBytes,
                    sampleRate: audioContext.sampleRate,
                    isThreaded:  artifact.sharedMemory,
                    variant:     artifact.threading,
                    memoryPages: artifact.minMemoryPages,
                    exportMap,
                    events,
                },
            });

            if (!this.gainNode) throw new Error('gainNode not initialized');
            this.workletNode.connect(this.gainNode);

            const initSuccess = await new Promise<boolean>((resolve) => {
                let readyReceived = false;

                this.workletNode!.port.onmessage = (
                    e: MessageEvent<{ type?: string; error?: unknown; events?: unknown; heap?: unknown; data?: unknown }>,
                ) => {
                    if (e.data.type === 'ready') {
                        readyReceived = true;
                        this.events.adopt(e.data.events);
                        log.debug(`[ProphecyOscillator] Engine ready (records ${this.events.inPlace ? 'in place' : 'batched'})`);
                        try { engineTelemetry.recordHyphonNativeHeap(e.data.heap); } catch (_) {}
                        resolve(true);
                    } else if (e.data.type === 'hyphon-heap') {
                        try { engineTelemetry.recordHyphonNativeHeap(e.data.data); } catch (_) {}
                    } else if (e.data.type === 'error') {
                        const payload = e.data as { error?: unknown };
                        const errDetail =
                            typeof payload.error === 'string'
                                ? payload.error
                                : payload.error != null
                                  ? String(payload.error)
                                  : 'unknown worklet error';
                        logEngineFallback(
                            'prophecy',
                            'wasm-worklet',
                            `worklet init-wasm error: ${errDetail}`,
                        );
                        resolve(false);
                    }
                };

                setTimeout(() => {
                    if (!readyReceived) {
                        logEngineFallback('prophecy', 'wasm-worklet', `worklet ready timeout (${PROPHECY_INIT_TIMEOUT_MS}ms)`);
                        resolve(false);
                    }
                }, PROPHECY_INIT_TIMEOUT_MS);
            });

            if (!initSuccess) {
                logEngineFallback('prophecy', 'wasm-worklet', 'worklet never reached ready state');
                this.cleanupWorklet();
                return false;
            }

            this.isReady = true;
            this.applyAllParameters();
            try { engineTelemetry.registerResolution('prophecy', hyphonNativeBackendName(artifact.threading), `worklet-ready (${artifact.wasm})`); } catch (_) {}
            return true;

        } catch (e) {
            logEngineFallback('prophecy', 'wasm-worklet', 'AudioWorklet.addModule or node creation failed', e);
            this.cleanupWorklet();
            return false;
        }
    }

    // ── MIDI ──────────────────────────────────────────────────────────────────

    noteOn(midiNote: number, velocity: number = 100, audioTime?: number): void {
        if (!this.isReady || !this.workletNode) return;
        this.events.noteOn(midiNote, velocity, audioTime);
    }

    noteOff(midiNote: number, audioTime?: number): void {
        if (!this.isReady || !this.workletNode) return;
        this.events.noteOff(midiNote, audioTime);
    }

    /**
     * Stop: drop the notes still queued for later frames, then reset what
     * sounds on the next block (the part's hard all-notes-off). A note sent
     * after this call is not cancelled by it.
     */
    allNotesOff(): void {
        if (!this.workletNode) return;
        this.events.stop(true);
    }

    // ── Parameters ────────────────────────────────────────────────────────────

    /**
     * Set a single synthesis parameter.
     * @param paramId  A `ProphecyParam.*` constant.
     * @param value    Normalised value (range depends on parameter — see ProphecyParams.ts).
     * @param audioTime Context time the change lands on: a PARAM_SET record on
     *                  that frame. Omitted or past, the voice's next block.
     */
    setParam(paramId: number, value: number, audioTime?: number): void {
        if (this.workletNode) this.events.param(paramId, value, audioTime);
    }

    // Convenience setters that also update the internal snapshot
    setWaveform(v: number, audioTime?: number)     { this.params.waveform     = v; this.setParam(ProphecyParam.WAVEFORM,      v, audioTime); }
    setVowel(v: number, audioTime?: number)        { this.params.vowel        = v; this.setParam(ProphecyParam.VOWEL,         v, audioTime); }
    setVolume(v: number, audioTime?: number)       { this.params.volume       = v; this.setParam(ProphecyParam.VOLUME,        v, audioTime); }
    setAttack(v: number, audioTime?: number)       { this.params.attack       = v; this.setParam(ProphecyParam.ATTACK,        v, audioTime); }
    setDecay(v: number, audioTime?: number)        { this.params.decay        = v; this.setParam(ProphecyParam.DECAY,         v, audioTime); }
    setSustain(v: number, audioTime?: number)      { this.params.sustain      = v; this.setParam(ProphecyParam.SUSTAIN,       v, audioTime); }
    setRelease(v: number, audioTime?: number)      { this.params.release      = v; this.setParam(ProphecyParam.RELEASE,       v, audioTime); }
    setPortamento(v: number, audioTime?: number)   { this.params.portamento   = v; this.setParam(ProphecyParam.PORTAMENTO,    v, audioTime); }
    setFormantShift(v: number, audioTime?: number) { this.params.formantShift = v; this.setParam(ProphecyParam.FORMANT_SHIFT, v, audioTime); }
    setResonance(v: number, audioTime?: number)    { this.params.resonance    = v; this.setParam(ProphecyParam.RESONANCE,     v, audioTime); }

    // ── Audio routing ─────────────────────────────────────────────────────────

    connect(dest: AudioNode): void {
        if (this.outputNode) this.outputNode.connect(dest);
    }

    disconnect(): void {
        if (this.outputNode) this.outputNode.disconnect();
    }

    // ── Cleanup ───────────────────────────────────────────────────────────────

    cleanup(): void {
        this.cleanupWorklet();
        if (this.gainNode) {
            this.gainNode.disconnect();
            this.gainNode = null;
        }
        if (this.outputNode) {
            this.outputNode.disconnect();
            this.outputNode = null;
        }
        this.isReady = false;
    }

    // ── Private helpers ───────────────────────────────────────────────────────

    private cleanupWorklet(): void {
        // Before the dispose message: an in-place writer must not outlive the voice's ring.
        this.events.close();
        if (this.workletNode) {
            // hyphon_native is shared by every voice in the audio session: ask the
            // processor to destroy its handle before the port goes away.
            this.workletNode.port.postMessage({ type: 'dispose' });
            this.workletNode.disconnect();
            this.workletNode.port.close();
            this.workletNode = null;
        }
    }

    /** Re-apply all parameters after the worklet becomes ready. */
    private applyAllParameters(): void {
        this.setWaveform(this.params.waveform);
        this.setVowel(this.params.vowel);
        this.setVolume(this.params.volume);
        this.setAttack(this.params.attack);
        this.setDecay(this.params.decay);
        this.setSustain(this.params.sustain);
        this.setRelease(this.params.release);
        this.setPortamento(this.params.portamento);
        this.setFormantShift(this.params.formantShift);
        this.setResonance(this.params.resonance);
    }
}
