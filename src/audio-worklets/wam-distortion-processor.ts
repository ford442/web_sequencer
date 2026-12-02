// src/audio-worklets/wam-distortion-processor.ts
// The "WASM OSC distortion" (#1663): a soft-clip waveshaper per node, run by the
// AssemblyScript kernel (assembly/distortion.ts, exported by src/wasm/wamFilter.wasm).
//
// A drop-in stage inside `Voice`, after the filter: whatever oscillator and filter
// feed it, the signal leaves shaped by the same kernel. The main thread compiles the
// module once and passes it in processorOptions; each node owns its instance (one
// fixed 64 KiB page, no imports, no growth).

import { wlog } from './wlog';
import { WAM_FILTER_ABI_VERSION } from './wamFilter';
import {
    WAM_DISTORTION_PROCESSOR,
    distortionSettingsChanged,
    hasWamDistortionApi,
    type WamDistortionExports,
    type WamDistortionInMessage,
    type WamDistortionOutMessage,
    type WamDistortionProcessorOptions,
    type WamDistortionSettings,
} from './wamDistortion';

class WamDistortionProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return [
            { name: 'drive', defaultValue: 0.4, minValue: 0, maxValue: 1, automationRate: 'k-rate' as const },
            { name: 'mix', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' as const },
        ];
    }

    private x: WamDistortionExports | null = null;
    private inBuf: Float32Array | null = null;
    private outBuf: Float32Array | null = null;
    private maxFrames = 0;
    private applied: WamDistortionSettings | null = null;
    /** True after a block that ran real input, so a silent gap re-primes the ramp once. */
    private dirty = false;
    private disposed = false;
    private failed = false;

    constructor(options?: { processorOptions?: unknown }) {
        super();
        this.port.onmessage = (event: MessageEvent<WamDistortionInMessage>) => {
            if (event.data?.type === 'dispose') this.disposed = true;
        };
        const init = (options?.processorOptions ?? {}) as Partial<WamDistortionProcessorOptions>;
        this.attach(init.module);
    }

    private post(message: WamDistortionOutMessage): void {
        this.port.postMessage(message);
    }

    private attach(module: WebAssembly.Module | undefined): void {
        try {
            if (!(module instanceof WebAssembly.Module)) {
                throw new Error('processorOptions.module is not a WebAssembly.Module');
            }
            const exports = new WebAssembly.Instance(module, {}).exports;
            if (!hasWamDistortionApi(exports)) throw new Error('wamFilter.wasm is missing its distortion exports');
            const abi = exports.abiVersion();
            if (abi !== WAM_FILTER_ABI_VERSION) {
                throw new Error(`wamFilter.wasm ABI ${abi}, worklet expects ${WAM_FILTER_ABI_VERSION}`);
            }
            this.maxFrames = exports.maxFrames();
            this.inBuf = new Float32Array(exports.memory.buffer, exports.inPtr(), this.maxFrames);
            this.outBuf = new Float32Array(exports.memory.buffer, exports.outPtr(), this.maxFrames);
            this.x = exports;
            wlog(`[WamDistortion] node ready: sr=${sampleRate} maxFrames=${this.maxFrames}`);
            this.post({ type: 'ready', maxFrames: this.maxFrames });
        } catch (e) {
            this.failed = true;
            this.post({ type: 'error', reason: e instanceof Error ? e.message : String(e) });
        }
    }

    process(
        inputs: Float32Array[][],
        outputs: Float32Array[][],
        parameters: Record<string, Float32Array>,
    ): boolean {
        if (this.disposed) return false;
        const out = outputs[0]?.[0];
        const x = this.x;
        if (!out || !x || this.failed) return true;

        const input = inputs[0]?.[0];
        if (!input) {
            // Nothing connected: output is already zero. The next note starts at its own settings.
            if (this.dirty) {
                x.resetDistortion();
                this.dirty = false;
            }
            return true;
        }

        const next: WamDistortionSettings = {
            drive: parameters.drive[0] ?? 0.4,
            mix: parameters.mix[0] ?? 1,
        };
        if (distortionSettingsChanged(this.applied, next)) {
            // Refused arguments (NaN from a bad automation) leave the last settings.
            if (x.configureDistortion(next.drive, next.mix) === 1) this.applied = next;
        }
        if (!this.applied) return true; // never configured: stay silent rather than pass raw audio

        const inBuf = this.inBuf!;
        const outBuf = this.outBuf!;
        for (let start = 0; start < input.length; start += this.maxFrames) {
            const n = Math.min(this.maxFrames, input.length - start);
            for (let k = 0; k < n; k++) inBuf[k] = input[start + k]!;
            const done = x.processDistortion(n);
            for (let k = 0; k < done; k++) out[start + k] = outBuf[k]!;
        }
        this.dirty = true;
        return true;
    }
}

registerProcessor(WAM_DISTORTION_PROCESSOR, WamDistortionProcessor);
