// src/audio-worklets/cpp-distortion-processor.ts
// The "C++ distortion" (#1663): one tanh-style soft-clip waveshaper per node, run
// by the C++ kernel (emscripten/cpp_osc.cpp, the `cdst_*` exports of
// public/cpp_osc.wasm) — f32x4 SIMD where the build has it.
//
// A drop-in stage inside `Voice`, after the filter, exactly like the WASM OSC,
// Rust and DWGS distortions: whatever oscillator engine and filter source feed it,
// the signal leaves shaped by the C++ kernel. The oscillator, the filter and the
// distortion are independent: this node never renders a wave and never filters.
//
// The main thread compiles the module once and passes it in processorOptions, so
// every node instantiates synchronously in its constructor. Each node owns its
// instance (2 fixed pages, no imports, no growth): nodes share nothing.

import { wlog } from './wlog';
import {
    CPP_DISTORTION_PROCESSOR,
    distortionSettingsChanged,
    instantiateCppDistortion,
    type CppDistortionExports,
    type CppDistortionInMessage,
    type CppDistortionOutMessage,
    type CppDistortionProcessorOptions,
    type CppDistortionSettings,
} from './cppDistortion';

class CppDistortionProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        // Same names and ranges as the other distortion nodes: the bridge treats them alike.
        return [
            { name: 'drive', defaultValue: 0.4, minValue: 0, maxValue: 1, automationRate: 'k-rate' as const },
            { name: 'mix', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' as const },
        ];
    }

    private x: CppDistortionExports | null = null;
    private buf: Float32Array | null = null;
    private maxFrames = 0;
    private applied: CppDistortionSettings | null = null;
    /** True after a block that ran real input, so a silent gap makes the next note start at its knobs. */
    private dirty = false;
    private disposed = false;
    private failed = false;

    constructor(options?: { processorOptions?: unknown }) {
        super();
        this.port.onmessage = (event: MessageEvent<CppDistortionInMessage>) => {
            if (event.data?.type === 'dispose') this.disposed = true;
        };
        const init = (options?.processorOptions ?? {}) as Partial<CppDistortionProcessorOptions>;
        this.attach(init.module);
    }

    private post(message: CppDistortionOutMessage): void {
        this.port.postMessage(message);
    }

    private attach(module: WebAssembly.Module | undefined): void {
        try {
            if (!(module instanceof WebAssembly.Module)) {
                throw new Error('processorOptions.module is not a WebAssembly.Module');
            }
            const exports = instantiateCppDistortion(module);
            // Find out now, not on the first note, whether the kernel takes the defaults.
            if (exports.cdst_configure(0.4, 1) !== 1) throw new Error('cdst_configure refused its defaults');
            exports.cdst_reset();
            // Fixed memory: the buffer never detaches, so the view is stable.
            this.maxFrames = exports.cosc_max_frames();
            this.buf = new Float32Array(exports.memory.buffer, exports.cdst_buf_ptr(), this.maxFrames);
            this.x = exports;
            wlog(`[CppDistortion] node ready: sr=${sampleRate} maxFrames=${this.maxFrames}`);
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
            // Nothing connected: output is already zero. The next note starts at its own
            // knobs, not ramping from where the last one ended.
            if (this.dirty) {
                x.cdst_reset();
                this.dirty = false;
            }
            return true;
        }

        const next: CppDistortionSettings = {
            drive: parameters.drive[0] ?? 0.4,
            mix: parameters.mix[0] ?? 1,
        };
        if (distortionSettingsChanged(this.applied, next)) {
            // Refused arguments (NaN from a bad automation) leave the last settings.
            if (x.cdst_configure(next.drive, next.mix) === 1) this.applied = next;
        }
        if (!this.applied) return true; // never configured: stay silent rather than pass raw audio

        const buf = this.buf!;
        for (let start = 0; start < input.length; start += this.maxFrames) {
            const n = Math.min(this.maxFrames, input.length - start);
            // Element loops, not subarray() + set(): no view allocation per block.
            for (let k = 0; k < n; k++) buf[k] = input[start + k]!;
            const done = x.cdst_process(n);
            for (let k = 0; k < done; k++) out[start + k] = buf[k]!;
        }
        this.dirty = true;
        return true;
    }
}

registerProcessor(CPP_DISTORTION_PROCESSOR, CppDistortionProcessor);
