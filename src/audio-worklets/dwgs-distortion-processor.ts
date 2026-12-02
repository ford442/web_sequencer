// src/audio-worklets/dwgs-distortion-processor.ts
// The "DWGS distortion" (#1663): one biased diode-pair saturation (with a DC
// blocker) per node, run by the DWGS kernel (dwgs-audio/, the `ddst_*` exports
// of public/dwgs_osc.wasm).
//
// A drop-in stage inside `Voice`, after the filter, exactly like the WASM OSC and
// Rust distortions: whatever oscillator engine and filter source feed it, the
// signal leaves shaped by the DWGS kernel. The oscillator, the filter and the
// distortion are independent: this node never renders a wave and never filters.
//
// The main thread compiles the module once and passes it in processorOptions, so
// every node instantiates synchronously in its constructor. Each node owns its
// instance (2 fixed pages, no imports, no growth): nodes share nothing.

import { wlog } from './wlog';
import {
    DWGS_DISTORTION_PROCESSOR,
    distortionSettingsChanged,
    instantiateDwgsDistortion,
    type DwgsDistortionExports,
    type DwgsDistortionInMessage,
    type DwgsDistortionOutMessage,
    type DwgsDistortionProcessorOptions,
    type DwgsDistortionSettings,
} from './dwgsDistortion';

class DwgsDistortionProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        // Same names and ranges as the other distortion nodes: the bridge treats them alike.
        return [
            { name: 'drive', defaultValue: 0.4, minValue: 0, maxValue: 1, automationRate: 'k-rate' as const },
            { name: 'mix', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' as const },
        ];
    }

    private x: DwgsDistortionExports | null = null;
    private buf: Float32Array | null = null;
    private maxFrames = 0;
    private applied: DwgsDistortionSettings | null = null;
    /** True after a block that ran real input, so a silent gap resets the stage once. */
    private dirty = false;
    private disposed = false;
    private failed = false;

    constructor(options?: { processorOptions?: unknown }) {
        super();
        this.port.onmessage = (event: MessageEvent<DwgsDistortionInMessage>) => {
            if (event.data?.type === 'dispose') this.disposed = true;
        };
        const init = (options?.processorOptions ?? {}) as Partial<DwgsDistortionProcessorOptions>;
        this.attach(init.module);
    }

    private post(message: DwgsDistortionOutMessage): void {
        this.port.postMessage(message);
    }

    private attach(module: WebAssembly.Module | undefined): void {
        try {
            if (!(module instanceof WebAssembly.Module)) {
                throw new Error('processorOptions.module is not a WebAssembly.Module');
            }
            const exports = instantiateDwgsDistortion(module);
            // The rate is the one thing the kernel would refuse; find out now, not on the first note.
            if (exports.ddst_configure(sampleRate, 0.4, 1) !== 1) {
                throw new Error(`ddst_configure refused the rate ${sampleRate}`);
            }
            exports.ddst_reset();
            // Fixed memory: the buffer never detaches, so the view is stable.
            this.maxFrames = exports.dwgs_max_frames();
            this.buf = new Float32Array(exports.memory.buffer, exports.ddst_buf_ptr(), this.maxFrames);
            this.x = exports;
            wlog(`[DwgsDistortion] node ready: sr=${sampleRate} maxFrames=${this.maxFrames}`);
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
            // Nothing connected: output is already zero. The next note starts from
            // rest at its own settings, so a stale DC-blocker tail cannot leak into it.
            if (this.dirty) {
                x.ddst_reset();
                this.dirty = false;
            }
            return true;
        }

        const next: DwgsDistortionSettings = {
            drive: parameters.drive[0] ?? 0.4,
            mix: parameters.mix[0] ?? 1,
        };
        if (distortionSettingsChanged(this.applied, next)) {
            // Refused arguments (NaN from a bad automation) leave the last settings.
            if (x.ddst_configure(sampleRate, next.drive, next.mix) === 1) this.applied = next;
        }
        if (!this.applied) return true; // never configured: stay silent rather than pass raw audio

        const buf = this.buf!;
        for (let start = 0; start < input.length; start += this.maxFrames) {
            const n = Math.min(this.maxFrames, input.length - start);
            // Element loops, not subarray() + set(): no view allocation per block.
            for (let k = 0; k < n; k++) buf[k] = input[start + k]!;
            const done = x.ddst_process(n);
            for (let k = 0; k < done; k++) out[start + k] = buf[k]!;
        }
        this.dirty = true;
        return true;
    }
}

registerProcessor(DWGS_DISTORTION_PROCESSOR, DwgsDistortionProcessor);
