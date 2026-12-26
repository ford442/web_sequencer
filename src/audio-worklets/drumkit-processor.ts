// src/audio-worklets/drumkit-processor.ts
// AudioWorklet for analog 808/909 drums: one drumkit_* voice (kick / snare /
// closed + open hat) on the audio session's shared hyphon_native instance.
// Triggers are pushed into the voice's native event ring and start on their
// own frame — the same clock the 303 and Prophecy voices use (#1344 P4).
// Each trigger carries its hit's pan; the kit renders planar stereo.
// Live hits arrive as control-plane records (#1497) from DrumKitEngine's
// EventBus route: batched messages until the kit is ready, then — on the
// pthread build — straight into the voice's own native ring, which the ready
// message offers (P2). The 'trigger' message stays for tools and tests.
// Output 0 is the kit. Outputs 1-4 (kick, snare, closed hat, open hat) carry the
// voices 'set-split' takes out of it for the mixer's strips (#1796).

import { DRUMKIT_REQUIRED_WASM_EXPORTS, formatMissingWasmExports, hasDrumkitApi } from './hyphonNativeImports';
import { DrumkitEvent, VoiceEvent } from '../shared/rt/hyphonNativeExports';
import type { RingTransport } from '../shared/rt/eventTransport';
import { NativeVoiceProcessor, type NativeVoiceRef } from './nativeVoiceProcessor';

/** Fields the port messages carry; each message type reads a few of them. */
interface DrumkitMessageData {
    kit?: number;
    voice?: number;
    velocity?: number;
    a?: number;
    b?: number;
    c?: number;
    d?: number;
    pan?: number;
    audioTime?: number;
    /** 'set-split': bit mask (1 << voice) of voices on their own output. */
    mask?: number;
}

interface DrumkitInitData {
    wasmBytes: ArrayBuffer;
    sampleRate: number;
    isThreaded: boolean;
    memoryPages?: number;
    exportMap?: Record<string, string>;
    /** EngineEventSink.transport of the main thread's EventBus route. */
    events?: unknown;
}

class DrumkitProcessor extends NativeVoiceProcessor {
    private voice: NativeVoiceRef | null = null;
    private initializing = false;
    private split = false;
    /** `events`: the voice's native ring, for the main thread to write in place. */
    private readonly readyMessage: { type: 'ready'; heap: unknown; events: RingTransport | undefined } = {
        type: 'ready',
        heap: undefined,
        events: undefined,
    };
    private readonly errorMessage = { type: 'error' as const, error: '' };

    constructor() {
        super('drumkit', '[Drumkit]');
        this.port.onmessage = this.handleMessage.bind(this);
    }

    private async handleMessage(event: MessageEvent): Promise<void> {
        if (this.receiveEvents(event.data)) return;
        const { type, data } = event.data as { type: string; data?: unknown };

        if (type === 'init-wasm') {
            await this.initializeWasm(data as DrumkitInitData);
            return;
        }
        if (type === 'dispose') {
            this.dispose();
            return;
        }

        const voice = this.voice;
        if (!voice) return;
        const d = (data ?? {}) as DrumkitMessageData;

        switch (type) {
            case 'trigger':
                if (d.voice !== undefined) {
                    const frame = this.frameAt(d.audioTime);
                    // Same frame, pushed first: the trigger latches it.
                    this.pushEvent(voice, frame, DrumkitEvent.SetPan, d.voice, d.pan ?? 0);
                    this.pushEvent(
                        voice,
                        frame,
                        VoiceEvent.Trigger,
                        d.voice,
                        d.velocity ?? 1,
                        d.a ?? 0,
                        d.b ?? 0,
                        d.c ?? 0,
                        d.d ?? 0,
                    );
                }
                break;
            case 'set-kit':
                if (d.kit !== undefined) {
                    this.pushEvent(voice, this.frameAt(d.audioTime), DrumkitEvent.SetKit, d.kit, 0);
                }
                break;
            case 'set-split':
                this.split = !!d.mask;
                this.pushEvent(voice, this.frameAt(d.audioTime), DrumkitEvent.SetSplit, d.mask ?? 0, 0);
                break;
            case 'allNotesOff':
                // Transport stop: drop pending hits, including the ones still
                // in the inbox; ringing ones decay.
                this.drainEvents(voice);
                this.cancelNotes(voice);
                break;
            case 'choke-open-hat':
                this.pushEvent(voice, this.frameAt(d.audioTime), DrumkitEvent.ChokeOpenHat, 0, 0);
                break;
            default:
                break;
        }
    }

    private async initializeWasm(data: DrumkitInitData): Promise<void> {
        if (this.initializing || this.voice) return;
        this.initializing = true;
        this.attachEventInbox(data.events);
        let handle = 0;
        try {
            const native = await this.attachSession(
                {
                    wasmBytes: data.wasmBytes,
                    isThreaded: !!data.isThreaded,
                    memoryPages: data.memoryPages,
                    exportMap: data.exportMap,
                },
                data.sampleRate,
            );
            if (this.disposed) return;
            if (!native.memory) throw new Error('[Drumkit] No memory export/import found');

            if (!hasDrumkitApi(native.exports)) {
                throw new Error(
                    '[Drumkit] drumkit_* API not found in WASM exports. ' +
                    formatMissingWasmExports(native.instance.exports, [...DRUMKIT_REQUIRED_WASM_EXPORTS]),
                );
            }

            handle = this.x.drumkit_create();
            if (!handle) throw new Error('[Drumkit] drumkit_create() returned null handle');
            const ok = this.x.drumkit_init(handle, this.rateHz, NativeVoiceProcessor.MAX_BLOCK_FRAMES);
            if (ok !== 1) throw new Error(`[Drumkit] drumkit_init() returned ${ok}`);

            this.voice = { prefix: 'drumkit', handle };
            this.readyMessage.heap = native.stats;
            this.readyMessage.events = this.voiceRingTransport(this.voice) ?? undefined;
            this.port.postMessage(this.readyMessage);
        } catch (e: unknown) {
            if (handle) this.x.drumkit_destroy(handle);
            this.releaseSession();
            console.error('[Drumkit] WASM init failed:', e);
            this.errorMessage.error = e instanceof Error ? e.message : String(e);
            this.port.postMessage(this.errorMessage);
        } finally {
            this.initializing = false;
        }
    }

    /** Node teardown: the instance is shared, so hand the handle back explicitly. */
    private dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.voice) {
            try {
                this.x.drumkit_destroy(this.voice.handle);
            } catch (e) {
                console.warn('[Drumkit] drumkit_destroy failed:', e);
            }
            this.voice = null;
        }
        this.releaseSession();
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        if (this.disposed) return false;
        const output = outputs[0];
        if (!output) return true;

        const left = output[0];
        const right = output[1];
        const frames = left?.length ?? 128;
        this.beginBlock(frames);

        const voice = this.voice;
        if (!voice) {
            NativeVoiceProcessor.silence(left, right);
            return true;
        }

        this.perf.beginProcess(frames);
        try {
            this.drainEvents(voice);
            const stride = NativeVoiceProcessor.MAX_BLOCK_FRAMES;
            if (this.renderVoiceStereo(voice, frames, stride, left, right) && this.split) {
                for (let n = 1; n < outputs.length; n++) {
                    this.copyPlanarChannel(2 * n, frames, stride, outputs[n][0]);
                    this.copyPlanarChannel(2 * n + 1, frames, stride, outputs[n][1]);
                }
            }
        } catch (e) {
            this.processFailed(e, left, right);
        } finally {
            this.perf.endProcess();
        }
        return true;
    }
}

registerProcessor('drumkit-processor', DrumkitProcessor);
