// @mode: bridge
// The WebGPU distortion (#1663): a post-filter waveshaper whose transfer curve is
// baked on the GPU.
//
// The other distortion sources are AudioWorklet stages (a wasm kernel shapes the
// signal a block at a time). A GPU cannot be one (BUILD_NOTES `#wgsl-gpu`: no
// `navigator.gpu` in a worklet scope, and a `mapAsync` readback is asynchronous and
// jittery) — but a waveshaper is *defined* by its table, and rendering tables ahead
// of time is what the GPU is for. So this is a table source, like the WebGPU filter:
//
//   bake     async, once. One compute dispatch writes a transfer curve for every step
//            of the DRIVE knob (`gpuDistortion.ts`: 101 curves of 4097 samples,
//            ~1.6 MB), read back into CPU memory. After that the GPU is not involved:
//            the bank survives a lost device, and a note never waits for it.
//   play     sync. A voice's node is `input → WaveShaperNode(curve) → wet gain → output`
//            in parallel with `input → dry gain → output` — the table is the shaper
//            node's own curve, MIX is the two gains, and nothing runs per sample here.
//   bounce   `OfflineDistortionStage` reads the same table with the same interpolation.
//
// Until the bake lands (or when WebGPU is not usable) the stage is *unavailable* with
// the reason, so `VoiceDistortion` plays the note undistorted and says so — the
// shaper has no native equivalent to stand in, unlike the filter's biquad.

import { engineTelemetry } from '../utils/engineTelemetry';
import { log } from '../utils/log';
import { distortionKnobs, type DistortionKnobs } from './backends/distortionSource';
import {
    GPU_DISTORTION_BANK_BYTES,
    GPU_DISTORTION_CURVE_COUNT,
    GPU_DISTORTION_DRIVE_STEPS,
    GPU_DISTORTION_TABLE_SIZE,
    gpuDistortionBankProblem,
    gpuDistortionCurveIndex,
} from './backends/gpuDistortion';
import { distortionShader } from './WebGpuDistortionShader';
import type { DistortionNode, DistortionStage } from './distortionStages';

/** What a bake needs from the GPU: the shared device, or nothing (the oscillator owns its lifecycle). */
export interface DistortionGpu {
    isSupported: boolean;
    device: GPUDevice | null;
}

/** A curve, as `WaveShaperNode.curve` takes it (never a view of a SharedArrayBuffer). */
type Curve = Float32Array<ArrayBuffer>;

const WORKGROUP_SIZE = 64;
const UNIFORM_BYTES = 16;

/** Never wait on a GPU forever: a bounce that asks for a bank gives up after this. */
export const GPU_DISTORTION_BAKE_TIMEOUT_MS = 10_000;

const UNAVAILABLE = 'WebGPU is unavailable (no adapter, or the device was lost)';

/** One voice's table distortion: a shaper on the baked curve, in parallel with the dry signal. */
export class GpuDistortionNode implements DistortionNode {
    readonly input: GainNode;
    readonly output: GainNode;
    private readonly shaper: WaveShaperNode;
    private readonly dry: GainNode;
    private readonly wet: GainNode;
    private readonly owner: WebGpuDistortion;
    private curveIndex = -1;
    private disposed = false;

    constructor(owner: WebGpuDistortion, context: BaseAudioContext) {
        this.owner = owner;
        this.input = context.createGain();
        this.output = context.createGain();
        this.shaper = context.createWaveShaper();
        this.dry = context.createGain();
        this.wet = context.createGain();
        // 'none': no oversampling latency to put the wet path out of step with the dry one,
        // and the lookup is the one a bounce reproduces. (The wasm distortions do not oversample either.)
        this.shaper.oversample = 'none';
        this.input.connect(this.shaper);
        this.shaper.connect(this.wet);
        this.wet.connect(this.output);
        this.input.connect(this.dry);
        this.dry.connect(this.output);
    }

    get alive(): boolean {
        return !this.disposed;
    }

    /** The baked curve for the drive (only when it changed), and the two mix gains at `when`. */
    set(when: number, knobs: DistortionKnobs): void {
        const { drive, mix } = distortionKnobs({ distortionDrive: knobs.drive, distortionMix: knobs.mix });
        const index = gpuDistortionCurveIndex(drive);
        if (index !== this.curveIndex) {
            const table = this.owner.curveAt(index);
            if (table) {
                this.shaper.curve = table;
                this.curveIndex = index;
            }
        }
        this.dry.gain.setValueAtTime(1 - mix, when);
        this.wet.gain.setValueAtTime(mix, when);
    }

    /** Take the voice out of the graph; a node is cheap, so there is no pool to hand it back to. */
    release(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (const node of [this.input, this.shaper, this.dry, this.wet, this.output]) {
            try {
                node.disconnect();
            } catch {
                /* not connected */
            }
        }
    }
}

export class WebGpuDistortion implements DistortionStage {
    /** After a failed bake, how long before it is tried again. */
    static readonly RETRY_AFTER_MS = 2000;

    /** Every curve, curve-major; null until a bake succeeds. */
    private bank: Curve | null = null;
    private baking: Promise<string | null> | null = null;
    private failedAt = -Infinity;
    /** Bumped by `dispose`, so a bake that was running then does not repopulate the bank. */
    private epoch = 0;
    /** Why the last bake failed, or null. */
    failure: string | null = null;

    private readonly gpu: DistortionGpu;
    private readonly now: () => number;

    constructor(gpu: DistortionGpu, now: () => number = () => Date.now()) {
        this.gpu = gpu;
        this.now = now;
    }

    get isReady(): boolean {
        return this.bank !== null;
    }

    /** Bake the bank now (idempotent). Resolves null when it is ready, else why not. */
    init(): Promise<string | null> {
        if (this.bank) return Promise.resolve(null);
        if (this.baking) return this.baking;
        if (!this.gpu.isSupported || !this.gpu.device) return Promise.resolve(this.fail(UNAVAILABLE));
        const epoch = this.epoch;
        const job = this.bake(this.gpu.device)
            .then((result) => {
                if (epoch !== this.epoch) return 'the GPU distortion was disposed while baking';
                if (typeof result === 'string') return this.fail(result);
                this.bank = result.bank;
                this.failure = null;
                try {
                    engineTelemetry.recordLatency('gpu-distortion-bank', result.ms);
                    engineTelemetry.registerResolution(
                        'distortion',
                        'webgpu',
                        `ready (${GPU_DISTORTION_CURVE_COUNT} curves × ${GPU_DISTORTION_TABLE_SIZE}, ${result.ms.toFixed(1)} ms)`,
                    );
                } catch {
                    /* telemetry is best-effort */
                }
                log.debug(`[WebGpuDistortion] baked ${GPU_DISTORTION_CURVE_COUNT} curves in ${result.ms.toFixed(1)} ms`);
                return null;
            })
            .catch((e: unknown) => this.fail(`the GPU bake threw: ${e instanceof Error ? e.message : String(e)}`))
            .finally(() => {
                this.baking = null;
            });
        this.baking = job;
        return job;
    }

    /**
     * Like `init`, for a bounce: waits for the bake, but not forever. Null when the
     * bank is ready, else the reason it will not be.
     */
    async whenReady(): Promise<string | null> {
        if (this.bank) return null;
        if (this.failure && this.now() - this.failedAt < WebGpuDistortion.RETRY_AFTER_MS) return this.failure;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                this.init(),
                new Promise<string>((resolve) => {
                    timer = setTimeout(() => resolve(`the GPU bake did not finish in ${GPU_DISTORTION_BAKE_TIMEOUT_MS} ms`), GPU_DISTORTION_BAKE_TIMEOUT_MS);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Why `acquire` would return null right now, or null when it would not. A missing
     * bank starts its bake (at most once per retry window), so this is the "warm"
     * for a stage that was not baked at boot or whose bake failed.
     */
    unavailableReason(context: BaseAudioContext): string | null {
        if (typeof context.createWaveShaper !== 'function') return 'WaveShaperNode is unavailable on this context';
        if (this.bank) return null;
        if (this.baking) return 'the GPU distortion table is still baking';
        if (!this.gpu.isSupported || !this.gpu.device) return UNAVAILABLE;
        if (this.failure && this.now() - this.failedAt < WebGpuDistortion.RETRY_AFTER_MS) return this.failure;
        void this.init();
        return 'the GPU distortion table is still baking';
    }

    /** A node on `context` for one voice, or null while unavailable. */
    acquire(context: BaseAudioContext): GpuDistortionNode | null {
        if (this.unavailableReason(context)) return null;
        try {
            return new GpuDistortionNode(this, context);
        } catch (e) {
            this.failure = `WaveShaperNode creation failed: ${e instanceof Error ? e.message : String(e)}`;
            return null;
        }
    }

    /** The baked curve for curve `index` (a view into the bank, never copied), or null before the bake. */
    curveAt(index: number): Curve | null {
        if (!this.bank) return null;
        const i = Math.min(GPU_DISTORTION_DRIVE_STEPS, Math.max(0, Math.round(index)));
        return this.bank.subarray(i * GPU_DISTORTION_TABLE_SIZE, (i + 1) * GPU_DISTORTION_TABLE_SIZE);
    }

    /** The curve a `drive` knob value selects (what a bounce reads). */
    tableForDrive(drive: number): Curve | null {
        return this.curveAt(gpuDistortionCurveIndex(drive));
    }

    /** Forget the bank; a bake that is running finishes and its result is dropped. */
    dispose(): void {
        this.epoch++;
        this.bank = null;
        this.baking = null;
        this.failure = null;
        this.failedAt = -Infinity;
    }

    private fail(reason: string): string {
        // Not announced to the user here: nothing has lost anything until a voice asks
        // for the distortion, and `VoiceDistortion` reports the substitution then. The
        // console line is once per distinct reason, not once per retry or per note.
        if (this.failure !== reason) console.warn(`[WebGpuDistortion] unavailable: ${reason}`);
        this.failure = reason;
        this.failedAt = this.now();
        return reason;
    }

    /** One dispatch over every (sample, curve), one readback. A reason string when it cannot. */
    private async bake(device: GPUDevice): Promise<{ bank: Curve; ms: number } | string> {
        const t0 = typeof performance !== 'undefined' ? performance.now() : this.now();
        const total = GPU_DISTORTION_CURVE_COUNT * GPU_DISTORTION_TABLE_SIZE;
        const limits = device.limits;
        if (limits && (GPU_DISTORTION_BANK_BYTES > limits.maxStorageBufferBindingSize || GPU_DISTORTION_BANK_BYTES > limits.maxBufferSize)) {
            return `the ${GPU_DISTORTION_BANK_BYTES} B bank exceeds this device's buffer limits`;
        }

        // A shader that does not compile does not throw: WebGPU reports it on an error
        // scope and hands back an invalid pipeline whose dispatches write nothing.
        const scoped = typeof device.pushErrorScope === 'function' && typeof device.popErrorScope === 'function';
        const bankBuffer = device.createBuffer({ size: GPU_DISTORTION_BANK_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const readBuffer = device.createBuffer({ size: GPU_DISTORTION_BANK_BYTES, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        const uniformBuffer = device.createBuffer({ size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        try {
            let invalid: string | null = null;
            let pipeline: GPUComputePipeline;
            let layout: GPUBindGroupLayout;
            if (scoped) device.pushErrorScope('validation');
            try {
                const module = device.createShaderModule({ code: distortionShader() });
                layout = device.createBindGroupLayout({
                    entries: [
                        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
                        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
                    ],
                });
                pipeline = device.createComputePipeline({
                    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                    compute: { module, entryPoint: 'main' },
                });
            } finally {
                if (scoped) {
                    const error = await device.popErrorScope();
                    if (error) invalid = error.message;
                }
            }
            if (invalid) return `the distortion shader or pipeline is invalid: ${invalid}`;

            const uniforms = new Uint32Array(UNIFORM_BYTES / 4);
            uniforms[0] = GPU_DISTORTION_TABLE_SIZE;
            uniforms[1] = GPU_DISTORTION_CURVE_COUNT;
            uniforms[2] = GPU_DISTORTION_DRIVE_STEPS;
            device.queue.writeBuffer(uniformBuffer, 0, uniforms);

            const bindGroup = device.createBindGroup({
                layout,
                entries: [
                    { binding: 0, resource: { buffer: uniformBuffer } },
                    { binding: 1, resource: { buffer: bankBuffer } },
                ],
            });
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(Math.ceil(GPU_DISTORTION_TABLE_SIZE / WORKGROUP_SIZE), GPU_DISTORTION_CURVE_COUNT);
            pass.end();
            encoder.copyBufferToBuffer(bankBuffer, 0, readBuffer, 0, GPU_DISTORTION_BANK_BYTES);
            device.queue.submit([encoder.finish()]);

            await readBuffer.mapAsync(GPUMapMode.READ);
            const bank = new Float32Array(total);
            bank.set(new Float32Array(readBuffer.getMappedRange()).subarray(0, total));
            readBuffer.unmap();

            const problem = gpuDistortionBankProblem(bank);
            if (problem) return problem;
            const ms = (typeof performance !== 'undefined' ? performance.now() : this.now()) - t0;
            return { bank, ms };
        } finally {
            bankBuffer.destroy();
            readBuffer.destroy();
            uniformBuffer.destroy();
        }
    }
}
