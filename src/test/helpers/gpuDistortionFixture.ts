// A GPU that "runs" the WebGPU distortion's bake by copying in what its f64 mirror
// says the shader writes. The shader itself is held to that mirror on a real adapter by
// `tools/measure_gpu_distortion.mjs`; this stands in for the device so the bridge — the
// dispatch geometry, the readback, the validation, the failure paths — can be tested
// without one.

import { vi } from 'vitest';
import {
    GPU_DISTORTION_CURVE_COUNT,
    GPU_DISTORTION_TABLE_SIZE,
    gpuDistortionCurve,
    gpuDistortionDriveOf,
} from '../../engines/backends/gpuDistortion';

/** The bank the shader is meant to write: every curve, curve-major, from the f64 mirror. */
export function mirrorBank(): Float32Array {
    const bank = new Float32Array(GPU_DISTORTION_CURVE_COUNT * GPU_DISTORTION_TABLE_SIZE);
    for (let c = 0; c < GPU_DISTORTION_CURVE_COUNT; c++) {
        bank.set(gpuDistortionCurve(gpuDistortionDriveOf(c)), c * GPU_DISTORTION_TABLE_SIZE);
    }
    return bank;
}

export interface FakeGpuOptions {
    /** The validation error the shader or pipeline raises (the error scope's result). */
    validationError?: string;
    /** Change what the "shader" wrote before it is read back. */
    corrupt?: (bank: Float32Array) => void;
    /** Make `mapAsync` reject. */
    mapError?: Error;
    /** Never finish the readback. */
    hang?: boolean;
    limits?: { maxStorageBufferBindingSize: number; maxBufferSize: number };
}

export interface FakeBuffer {
    size: number;
    usage: number;
    data: ArrayBuffer;
    destroy: ReturnType<typeof vi.fn>;
    mapAsync: ReturnType<typeof vi.fn>;
    getMappedRange: ReturnType<typeof vi.fn>;
    unmap: ReturnType<typeof vi.fn>;
}

export function stubGpuGlobals(): void {
    vi.stubGlobal('GPUBufferUsage', { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 });
    vi.stubGlobal('GPUMapMode', { READ: 1 });
    vi.stubGlobal('GPUShaderStage', { COMPUTE: 4 });
}

export function makeFakeGpu(opts: FakeGpuOptions = {}) {
    const buffers: FakeBuffer[] = [];
    const dispatches: Array<[number, number | undefined]> = [];
    const written: Array<ArrayBufferView | ArrayBuffer> = [];
    const device = {
        limits: opts.limits ?? { maxStorageBufferBindingSize: 1 << 26, maxBufferSize: 1 << 26 },
        pushErrorScope: vi.fn(),
        popErrorScope: vi.fn(() => Promise.resolve(opts.validationError ? { message: opts.validationError } : null)),
        createShaderModule: vi.fn((d: { code: string }) => ({ code: d.code })),
        createBindGroupLayout: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(() => ({})),
        createComputePipeline: vi.fn(() => ({})),
        createBindGroup: vi.fn(() => ({})),
        createBuffer: vi.fn((d: { size: number; usage: number }) => {
            const b: FakeBuffer = {
                size: d.size,
                usage: d.usage,
                data: new ArrayBuffer(d.size),
                destroy: vi.fn(),
                mapAsync: vi.fn(() => {
                    if (opts.hang) return new Promise<void>(() => {});
                    return opts.mapError ? Promise.reject(opts.mapError) : Promise.resolve();
                }),
                getMappedRange: vi.fn(() => b.data),
                unmap: vi.fn(),
            };
            buffers.push(b);
            return b;
        }),
        createCommandEncoder: vi.fn(() => ({
            beginComputePass: () => ({
                setPipeline: vi.fn(),
                setBindGroup: vi.fn(),
                dispatchWorkgroups: (x: number, y?: number) => dispatches.push([x, y]),
                end: vi.fn(),
            }),
            // The dispatch happens at submit; the copy into the readback buffer is where it shows up.
            copyBufferToBuffer: (_src: unknown, _so: number, dst: FakeBuffer) => {
                const bank = mirrorBank();
                opts.corrupt?.(bank);
                new Float32Array(dst.data).set(bank);
            },
            finish: vi.fn(() => ({})),
        })),
        queue: {
            writeBuffer: vi.fn((_b: unknown, _o: number, data: ArrayBufferView | ArrayBuffer) => written.push(data)),
            submit: vi.fn(),
        },
    };
    return { device: device as unknown as GPUDevice, raw: device, buffers, dispatches, written };
}

export interface FakeNode {
    name: string;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    gain?: { value: number; setValueAtTime: ReturnType<typeof vi.fn> };
    curve?: Float32Array | null;
    oversample?: string;
}

/** An AudioContext with just the nodes the table distortion creates. */
export function makeFakeAudioContext() {
    const nodes: FakeNode[] = [];
    const make = (name: string, extra: Partial<FakeNode> = {}): FakeNode => {
        const n: FakeNode = { name, connect: vi.fn(), disconnect: vi.fn(), ...extra };
        nodes.push(n);
        return n;
    };
    const ctx = {
        currentTime: 0,
        createGain: vi.fn(() => make('gain', { gain: { value: 1, setValueAtTime: vi.fn() } })),
        createWaveShaper: vi.fn(() => make('shaper', { curve: null, oversample: 'none' })),
    };
    return { ctx: ctx as unknown as BaseAudioContext, raw: ctx, nodes };
}
