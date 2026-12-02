// src/audio-worklets/rust-distortion-processor.ts
// The "Rust distortion" (#1663): a drive-controlled soft-clip waveshaper per node,
// run by the Rust kernel (rust-audio/, the `rdst_*` exports of public/rust_osc.wasm)
// four samples at a time in f32x4 lanes.
//
// A drop-in stage inside `Voice`, after the filter, exactly like the WASM OSC
// distortion: whatever oscillator engine and filter source feed it, the signal
// leaves shaped by the same kernel. The oscillator, the filter and the distortion
// are independent: this node never renders a wave and never filters.
//
// The main thread compiles the module once and passes it in processorOptions, so
// every node instantiates synchronously in its constructor. Each node owns its
// instance (2 fixed pages, no imports, no growth): nodes share nothing.

import { wlog } from './wlog';
import {
    RUST_DISTORTION_ABI_VERSION,
    RUST_DISTORTION_PROCESSOR,
    distortionSettingsChanged,
    hasRustDistortionApi,
    type RustDistortionExports,
    type RustDistortionInMessage,
    type RustDistortionOutMessage,
    type RustDistortionProcessorOptions,
    type RustDistortionSettings,
} from './rustDistortion';

class RustDistortionProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        // Same names and ranges as the WASM OSC distortion node: the bridge treats them alike.
        return [
            { name: 'drive', defaultValue: 0.4, minValue: 0, maxValue: 1, automationRate: 'k-rate' as const },
            { name: 'mix', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' as const },
        ];
    }

    private x: RustDistortionExports | null = null;
    private buf: Float32Array | null = null;
    private maxFrames = 0;
    private applied: RustDistortionSettings | null = null;
    /** True after a block that ran real input, so a silent gap re-primes the ramp once. */
    private dirty = false;
    private disposed = false;
    private failed = false;

    constructor(options?: { processorOptions?: unknown }) {
        super();
        this.port.onmessage = (event: MessageEvent<RustDistortionInMessage>) => {
            if (event.data?.type === 'dispose') this.disposed = true;
        };
        const init = (options?.processorOptions ?? {}) as Partial<RustDistortionProcessorOptions>;
        this.attach(init.module);
    }

    private post(message: RustDistortionOutMessage): void {
        this.port.postMessage(message);
    }

    private attach(module: WebAssembly.Module | undefined): void {
        try {
            if (!(module instanceof WebAssembly.Module)) {
                throw new Error('processorOptions.module is not a WebAssembly.Module');
            }
            const exports = new WebAssembly.Instance(module, {}).exports;
            if (!hasRustDistortionApi(exports)) throw new Error('rust_osc.wasm is missing rdst_* exports');
            const abi = exports.rosc_abi_version();
            if (abi !== RUST_DISTORTION_ABI_VERSION) {
                throw new Error(`rust_osc.wasm ABI ${abi}, worklet expects ${RUST_DISTORTION_ABI_VERSION}`);
            }
            // Fixed memory: the buffer never detaches, so the view is stable.
            this.maxFrames = exports.rosc_max_frames();
            this.buf = new Float32Array(exports.memory.buffer, exports.rdst_buf_ptr(), this.maxFrames);
            this.x = exports;
            // The kernel is v128 throughout (a module without SIMD fails to validate
            // on the main thread, by name), so this says which path `rdst_process` runs.
            const simd = exports.rosc_simd() === 1;
            wlog(`[RustDistortion] node ready: sr=${sampleRate} simd=${simd} maxFrames=${this.maxFrames}`);
            this.post({ type: 'ready', simd, maxFrames: this.maxFrames });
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
                x.rdst_reset();
                this.dirty = false;
            }
            return true;
        }

        const next: RustDistortionSettings = {
            drive: parameters.drive[0] ?? 0.4,
            mix: parameters.mix[0] ?? 1,
        };
        if (distortionSettingsChanged(this.applied, next)) {
            // Refused arguments (NaN from a bad automation) leave the last settings.
            if (x.rdst_configure(next.drive, next.mix) === 1) this.applied = next;
        }
        if (!this.applied) return true; // never configured: stay silent rather than pass raw audio

        const buf = this.buf!;
        for (let start = 0; start < input.length; start += this.maxFrames) {
            const n = Math.min(this.maxFrames, input.length - start);
            // Element loops, not subarray() + set(): no view allocation per block.
            for (let k = 0; k < n; k++) buf[k] = input[start + k]!;
            const done = x.rdst_process(n);
            for (let k = 0; k < done; k++) out[start + k] = buf[k]!;
        }
        this.dirty = true;
        return true;
    }
}

registerProcessor(RUST_DISTORTION_PROCESSOR, RustDistortionProcessor);
