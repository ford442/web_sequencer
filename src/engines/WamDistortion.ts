// @mode: bridge
// Main-thread side of the "WASM OSC distortion" (#1663): a post-filter waveshaper
// stage. The DSP is assembly/distortion.ts, exported by src/wasm/wamFilter.wasm and
// run per synth voice by src/audio-worklets/wam-distortion-processor.ts. This file only:
//   - fetches + validates + compiles the module once,
//   - loads the worklet once per context (workletRegistry),
//   - hands out pooled AudioWorkletNodes, one per voice that selected the distortion.
// It never shapes a sample on the main thread.
//
// Anything it cannot do returns null / not-ready with a reason; `Voice` then plays the
// note undistorted and reports it (`logDistortionSourceFallback`) — no silent path.

import { engineTelemetry } from '@/utils/engineTelemetry';
import { log } from '@/utils/log';
import { loadWorkletModule } from '../audio/runtime/workletRegistry';
import { WAM_FILTER_READY_TIMEOUT_MS, type WamFilterInitResult } from './WamFilter';
import {
    WAM_DISTORTION_PARAMS,
    WAM_DISTORTION_PROCESSOR,
    type WamDistortionOutMessage,
    type WamDistortionProcessorOptions,
    type WamDistortionSettings,
} from '../audio-worklets/wamDistortion';

const MODULE_NAME = 'wamFilter.wasm';
const TAG = 'WamDistortion';

/** A compiled module, or why there is none. */
export interface DistortionModuleLoad {
    module: WebAssembly.Module | null;
    bytes: number;
    reason: string | null;
    unsupported: boolean;
}

/** One pooled distortion: an AudioWorkletNode running its own kernel instance. */
export class WamDistortionNode {
    readonly node: AudioWorkletNode;
    readonly context: BaseAudioContext;
    private readonly owner: WamDistortion;
    private readonly driveParam: AudioParam;
    private readonly mixParam: AudioParam;
    private disposed = false;

    constructor(owner: WamDistortion, node: AudioWorkletNode, context: BaseAudioContext) {
        this.owner = owner;
        this.node = node;
        this.context = context;
        this.driveParam = node.parameters.get(WAM_DISTORTION_PARAMS.drive)!;
        this.mixParam = node.parameters.get(WAM_DISTORTION_PARAMS.mix)!;
    }

    get input(): AudioNode {
        return this.node;
    }

    get output(): AudioNode {
        return this.node;
    }

    get alive(): boolean {
        return !this.disposed;
    }

    /** Schedule the knobs at `when` (k-rate, so they land on a block). */
    set(when: number, s: WamDistortionSettings): void {
        this.driveParam.setValueAtTime(s.drive, when);
        this.mixParam.setValueAtTime(s.mix, when);
    }

    /** Disconnect and hand the node back to the pool. */
    release(): void {
        if (this.disposed) return;
        const now = this.context.currentTime;
        this.driveParam.cancelScheduledValues(now);
        this.mixParam.cancelScheduledValues(now);
        try {
            this.node.disconnect();
        } catch {
            /* not connected */
        }
        this.owner.recycle(this);
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        try {
            this.node.disconnect();
        } catch {
            /* not connected */
        }
        this.node.port.postMessage({ type: 'dispose' });
        this.node.port.onmessage = null;
    }
}

/** A pool of worklet distortion nodes. */
export class WamDistortion {
    private module: WebAssembly.Module | null = null;
    private context: BaseAudioContext | null = null;
    private readonly free: WamDistortionNode[] = [];
    private readonly all = new Set<WamDistortionNode>();
    isReady = false;
    /** Why the last init failed, or null. */
    failure: string | null = null;
    private supported = true;

    private readonly processorUrl: string;
    private readonly wasmUrl: string;

    constructor(processorUrl: string, wasmUrl: string) {
        this.processorUrl = processorUrl;
        this.wasmUrl = wasmUrl;
    }

    get isSupported(): boolean {
        return this.supported
            && typeof WebAssembly !== 'undefined'
            && typeof AudioWorkletNode !== 'undefined';
    }

    /** Nodes currently allocated (pooled + in use), for tests and the HUD. */
    get nodeCount(): number {
        return this.all.size;
    }

    async init(context: BaseAudioContext): Promise<WamFilterInitResult> {
        this.context = context;
        if (typeof AudioWorkletNode === 'undefined' || !context.audioWorklet) {
            this.supported = false;
            return this.fail('AudioWorklet unavailable');
        }
        if (!this.processorUrl || !this.wasmUrl) return this.fail('worklet or wasm URL missing');

        const loaded = await this.loadModule();
        if (!loaded.module) {
            if (loaded.unsupported) this.supported = false;
            return this.fail(loaded.reason ?? `${MODULE_NAME} unavailable`);
        }
        this.module = loaded.module;

        // Bounded: WebKit can hang inside addModule, and this runs on the boot path.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                loadWorkletModule(context, this.processorUrl, WAM_DISTORTION_PROCESSOR),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(
                        () => reject(new Error(`timed out after ${WAM_FILTER_READY_TIMEOUT_MS} ms`)),
                        WAM_FILTER_READY_TIMEOUT_MS,
                    );
                }),
            ]);
        } catch (e) {
            return this.fail('AudioWorklet.addModule failed', e);
        } finally {
            clearTimeout(timer);
        }

        // Probe: one real node must instantiate in the worklet scope and report `ready`.
        let probe: WamDistortionNode;
        try {
            probe = this.createNode(context);
        } catch (e) {
            return this.fail('AudioWorkletNode creation failed', e);
        }
        const ready = await this.awaitReady(probe);
        if (!ready.ok) {
            probe.dispose();
            this.all.delete(probe);
            return this.fail(ready.reason);
        }
        this.free.push(probe);
        this.isReady = true;
        this.failure = null;
        try {
            engineTelemetry.registerResolution('distortion', 'wam', `ready (${ready.reason})`);
        } catch {
            /* telemetry is best-effort */
        }
        log.debug(`[${TAG}] ready: ${loaded.bytes} B, ${ready.reason}`);
        return { ok: true, reason: ready.reason };
    }

    /** Why `acquire(context)` would return null right now, or null when it would not. */
    unavailableReason(context: BaseAudioContext): string | null {
        if (!this.isSupported) return this.failure ?? 'not supported in this environment';
        if (!this.isReady || !this.module) return this.failure ?? 'not initialized';
        if (context !== this.context) return 'different AudioContext (offline render)';
        return null;
    }

    /** A distortion on `context`: a pooled node, else a new one. Null when unavailable. */
    acquire(context: BaseAudioContext): WamDistortionNode | null {
        if (this.unavailableReason(context)) return null;
        const pooled = this.free.pop();
        if (pooled) return pooled;
        try {
            return this.createNode(context);
        } catch (e) {
            this.failure = `AudioWorkletNode creation failed: ${e instanceof Error ? e.message : String(e)}`;
            return null;
        }
    }

    /** Called by `WamDistortionNode.release()`. */
    recycle(node: WamDistortionNode): void {
        if (node.alive && this.all.has(node) && !this.free.includes(node)) this.free.push(node);
    }

    dispose(): void {
        for (const node of this.all) node.dispose();
        this.all.clear();
        this.free.length = 0;
        this.module = null;
        this.isReady = false;
    }

    private offlineLoad: Promise<DistortionModuleLoad> | null = null;

    /**
     * The compiled kernel for an offline render: a bounce cannot use a node of the live
     * context, so it instantiates this same module on its own thread
     * (`OfflineDistortionStage`). The live stage's module when it has one; otherwise it
     * is loaded once (a failed load is not cached, so a network blip can recover).
     */
    loadOfflineModule(): Promise<DistortionModuleLoad> {
        if (this.module) {
            return Promise.resolve({ module: this.module, bytes: 0, reason: null, unsupported: false });
        }
        if (!this.offlineLoad) {
            this.offlineLoad = this.loadModule().then((loaded) => {
                if (!loaded.module) this.offlineLoad = null;
                return loaded;
            });
        }
        return this.offlineLoad;
    }

    private async loadModule(): Promise<DistortionModuleLoad> {
        const none = (reason: string, unsupported = false, bytes = 0) =>
            ({ module: null, bytes, reason, unsupported });
        let bytes: ArrayBuffer;
        try {
            const response = await fetch(this.wasmUrl);
            if (!response.ok) return none(`${MODULE_NAME} fetch HTTP ${response.status} (${this.wasmUrl})`);
            bytes = await response.arrayBuffer();
        } catch (e) {
            return none(`${MODULE_NAME} fetch failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (!WebAssembly.validate(bytes)) {
            return none(`${MODULE_NAME} does not validate: engine lacks WASM simd/bulk-memory`, true, bytes.byteLength);
        }
        try {
            return { module: await WebAssembly.compile(bytes), bytes: bytes.byteLength, reason: null, unsupported: false };
        } catch (e) {
            return none(`${MODULE_NAME} compile failed: ${e instanceof Error ? e.message : String(e)}`, false, bytes.byteLength);
        }
    }

    private createNode(context: BaseAudioContext): WamDistortionNode {
        const processorOptions: WamDistortionProcessorOptions = { module: this.module! };
        const node = new AudioWorkletNode(context, WAM_DISTORTION_PROCESSOR, {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            channelCount: 1,
            channelCountMode: 'explicit',
            processorOptions,
        });
        const distortion = new WamDistortionNode(this, node, context);
        node.port.onmessage = (event: MessageEvent<WamDistortionOutMessage>) => {
            if (event.data?.type === 'error') {
                // A node created after a good probe failing is unexpected: it stays
                // silent, so say so rather than let it look like a muted voice.
                console.error(`[${TAG}] node failed in the worklet: ${event.data.reason}`);
                this.failure = `node failed in the worklet: ${event.data.reason}`;
            }
        };
        this.all.add(distortion);
        return distortion;
    }

    private awaitReady(node: WamDistortionNode): Promise<WamFilterInitResult> {
        return new Promise((resolve) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                resolve({ ok: false, reason: `worklet ready timeout (${WAM_FILTER_READY_TIMEOUT_MS} ms)` });
            }, WAM_FILTER_READY_TIMEOUT_MS);
            const port = node.node.port;
            const previous = port.onmessage;
            port.onmessage = (event: MessageEvent<WamDistortionOutMessage>) => {
                const msg = event.data;
                if (settled || !msg) return;
                if (msg.type === 'ready' || msg.type === 'error') {
                    settled = true;
                    clearTimeout(timer);
                    port.onmessage = previous;
                    resolve(
                        msg.type === 'ready'
                            ? { ok: true, reason: `maxFrames=${msg.maxFrames}` }
                            : { ok: false, reason: `worklet init error: ${msg.reason}` },
                    );
                }
            };
        });
    }

    private fail(reason: string, err?: unknown): WamFilterInitResult {
        this.isReady = false;
        const cause = err instanceof Error ? err.message
            : typeof err === 'string' || typeof err === 'number' ? String(err)
                : err != null ? JSON.stringify(err) : null;
        const detail = cause ? `${reason}: ${cause}` : reason;
        this.failure = detail;
        // Not announced here: nothing has lost anything until a voice asks for the
        // distortion. `Voice` reports the substitution then, with this reason.
        console.warn(`[${TAG}] unavailable: ${detail}`);
        return { ok: false, reason: detail };
    }
}

// Process-wide handle (same pattern as the filter stages / oscillator registry).
let current: WamDistortion | null = null;

export function setWamDistortion(distortion: WamDistortion | null): void {
    current = distortion;
}

export function getWamDistortion(): WamDistortion | null {
    return current;
}
