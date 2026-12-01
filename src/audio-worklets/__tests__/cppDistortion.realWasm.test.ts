/**
 * The "C++ OSC distortion" (#1663) on the real public/cpp_osc.wasm.
 *
 * Integration tier: needs `pnpm run build:wasm:cpp` (and `build:wasm:wamfilter` for the
 * cross-kernel check), or `build:native`; a missing binary fails the tier closed.
 *
 *   1. Module contract: the distortion exports are in the module the cpp-* oscillator
 *      and the C++ filter run from, with no imports and the same fixed, non-shared memory.
 *   2. The shape: soft clip, odd-symmetric, bounded, level-normalised, mix 0 is a bypass,
 *      more drive means more harmonics, hostile input / arguments never poison the stream.
 *   3. It is the SAME curve as the WASM OSC distortion (static settings agree to f32
 *      rounding), so choosing a source keeps the character of a setting.
 *   4. Block handling: knob moves are ramped per block, a reset primes the next block at
 *      its target, nothing outside its own buffer and state is written, and the oscillator
 *      and the filter in the same instance are undisturbed.
 *   5. cpp-distortion-processor, run block by block as the audio thread would.
 *   6. The offline kernel (a bounce) is the processor's output bit for bit, on either
 *      build of the module.
 *
 * That the SIMD build and its scalar twin shape the same bits is in cppOscSimd.realWasm.test.ts.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkCppOscModule } from '../../../tools/check_cpp_osc_module.mjs';
import { CPP_OSC_SHAPE_ID, instantiateCppOsc, type CppOscInstance } from '../cppOsc';
import { CPP_FILTER_TYPE_ID } from '../cppFilter';
import {
    CPP_DISTORTION_ABI_VERSION,
    CPP_DISTORTION_PROCESSOR,
    CPP_DISTORTION_REQUIRED_EXPORTS,
    instantiateCppDistortion,
} from '../cppDistortion';
import type { WamDistortionExports } from '../wamDistortion';
import { createCppDistortionKernel, distortNoteOffline } from '../../audio/offline/OfflineDistortionStage';

const WASM = join(__dirname, '../../../public/cpp_osc.wasm');
const SCALAR_WASM = join(__dirname, '../../../public/cpp_osc_scalar.wasm');
const RUST_WASM = join(__dirname, '../../../public/rust_osc.wasm');
const WAM_WASM = join(__dirname, '../../wasm/wamFilter.wasm');
const RATE = 48000;
const BLOCK = 128;

const bytes = new Uint8Array(readFileSync(WASM));
const module = new WebAssembly.Module(bytes);
const scalarModule = new WebAssembly.Module(new Uint8Array(readFileSync(SCALAR_WASM)));

/** A fresh distortion instance (no cosc_init: a distortion never builds the oscillator's tables). */
function instance(m: WebAssembly.Module = module): CppOscInstance {
    return instantiateCppDistortion(m) as CppOscInstance;
}

function configured(drive: number, mix: number, m: WebAssembly.Module = module): CppOscInstance {
    const x = instance(m);
    expect(x.cdst_configure(drive, mix)).toBe(1);
    return x;
}

function buffer(x: CppOscInstance): Float32Array {
    return new Float32Array(x.memory.buffer, x.cdst_buf_ptr(), x.cosc_max_frames());
}

/** Stream `signal` through the kernel in `sizes`-sized chunks (repeating). */
function run(x: CppOscInstance, signal: Float32Array, sizes: number[] = [BLOCK]): Float32Array {
    const buf = buffer(x);
    const result = new Float32Array(signal.length);
    for (let at = 0, b = 0; at < signal.length; b++) {
        const n = Math.min(sizes[b % sizes.length], signal.length - at);
        buf.set(signal.subarray(at, at + n));
        expect(x.cdst_process(n)).toBe(n);
        result.set(buf.subarray(0, n), at);
        at += n;
    }
    return result;
}

function sine(freq: number, amp: number, frames: number): Float32Array {
    const s = new Float32Array(frames);
    for (let i = 0; i < frames; i++) s[i] = amp * Math.sin((2 * Math.PI * freq * i) / RATE);
    return s;
}

const lcgNoise = (seed: number, frames: number): Float32Array => {
    let s = seed;
    return Float32Array.from({ length: frames }, () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x40000000) - 1);
};

/** Magnitude of `signal` at `freq` (a single-bin DFT over a whole number of periods). */
function bin(signal: Float32Array, freq: number): number {
    let re = 0;
    let im = 0;
    for (let i = 0; i < signal.length; i++) {
        const w = (2 * Math.PI * freq * i) / RATE;
        re += signal[i] * Math.cos(w);
        im += signal[i] * Math.sin(w);
    }
    return (2 * Math.hypot(re, im)) / signal.length;
}

const peak = (s: Float32Array) => s.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

describe('module contract', () => {
    it('passes the release gate in both builds: the distortion is part of the one cpp_osc.wasm surface', () => {
        expect(checkCppOscModule(bytes)).toEqual([]);
        expect(checkCppOscModule(new Uint8Array(readFileSync(SCALAR_WASM)), { variant: 'scalar' })).toEqual([]);
    });

    it('imports nothing, so a worklet instantiates it with an empty import object', () => {
        expect(WebAssembly.Module.imports(module)).toEqual([]);
        expect(WebAssembly.Module.imports(scalarModule)).toEqual([]);
    });

    it('exports the distortion surface the worklet requires', () => {
        for (const m of [module, scalarModule]) {
            const names = new Set(WebAssembly.Module.exports(m).map((e) => e.name));
            for (const name of CPP_DISTORTION_REQUIRED_EXPORTS) expect(names.has(name), name).toBe(true);
        }
    });

    it('is ABI-compatible with the processor and keeps fixed, non-shared memory', () => {
        const x = instance();
        expect(x.cosc_abi_version()).toBe(CPP_DISTORTION_ABI_VERSION);
        expect(CPP_DISTORTION_ABI_VERSION).toBe(3);
        expect(x.cosc_max_frames()).toBe(1024);
        expect(x.memory.buffer).toBeInstanceOf(ArrayBuffer);
        const size = x.memory.buffer.byteLength;
        expect(() => x.memory.grow(1)).toThrow();
        expect(x.memory.buffer.byteLength).toBe(size);
    });

    it('keeps the distortion buffer inside memory and apart from every other buffer', () => {
        const x = instance();
        const n = x.cosc_max_frames() * 4;
        const d = x.cdst_buf_ptr();
        expect(d + n).toBeLessThanOrEqual(x.memory.buffer.byteLength);
        for (const other of [x.cosc_freq_ptr(), x.cosc_out_ptr(), x.cflt_buf_ptr()]) {
            expect(d + n <= other || other + n <= d, `overlaps ${other}`).toBe(true);
        }
    });

    it('refuses non-finite arguments and keeps the previous settings', () => {
        const x = configured(1, 1);
        expect(x.cdst_configure(NaN, 0.5)).toBe(0);
        expect(x.cdst_configure(0.5, Infinity)).toBe(0);
        expect(x.cdst_configure(-Infinity, 0.5)).toBe(0);
        expect(peak(run(x, sine(220, 0.25, 1024)))).toBeGreaterThan(0.5); // still driven hard
    });
});

describe('the waveshaper', () => {
    const FRAMES = 4800; // 0.1 s: whole periods of 100 / 200 / 500 Hz

    it('mix 0 is an exact bypass, and mix 1 is exactly the shaped signal', () => {
        const input = sine(500, 0.8, FRAMES);
        expect(Array.from(run(configured(1, 0), input))).toEqual(Array.from(input));
        // mix 1: no dry term left, so a bounded output whatever the input (the shaper's own range).
        const loud = run(configured(0.6, 1), lcgNoise(8, FRAMES).map((v) => v * 40));
        expect(peak(loud)).toBeLessThanOrEqual(1);
    });

    it('is odd-symmetric (no DC), bounded, and sends a full-scale input to full scale at every drive', () => {
        for (const drive of [0, 0.25, 0.5, 1]) {
            const x = configured(drive, 1);
            const pos = run(x, new Float32Array(BLOCK).fill(1));
            const neg = run(x, new Float32Array(BLOCK).fill(-1));
            expect(pos[BLOCK - 1]).toBeCloseTo(1, 5);
            expect(neg[BLOCK - 1]).toBeCloseTo(-1, 5);
            const loud = run(x, sine(100, 1, FRAMES));
            expect(peak(loud)).toBeLessThanOrEqual(1.0001);
            let sum = 0;
            for (const v of loud) sum += v;
            expect(Math.abs(sum / FRAMES)).toBeLessThan(1e-3);
        }
    });

    it('adds odd harmonics as drive rises, and none to a pure sine at zero mix', () => {
        const third = (drive: number) => {
            const out = run(configured(drive, 1), sine(100, 0.9, FRAMES));
            return bin(out, 300) / bin(out, 100);
        };
        expect(third(0.9)).toBeGreaterThan(third(0.3));
        expect(third(0.3)).toBeGreaterThan(third(0.05));
        expect(bin(run(configured(1, 0), sine(100, 0.9, FRAMES)), 300)).toBeLessThan(1e-4);
        // Even harmonics stay out: the curve is odd.
        const driven = run(configured(0.9, 1), sine(100, 0.9, FRAMES));
        expect(bin(driven, 200)).toBeLessThan(1e-3 * bin(driven, 100));
    });

    it('is monotonic', () => {
        const ramp = new Float32Array(BLOCK);
        for (let i = 0; i < BLOCK; i++) ramp[i] = -1 + (2 * i) / (BLOCK - 1);
        const out = run(configured(0.7, 1), ramp);
        for (let i = 1; i < BLOCK; i++) expect(out[i]).toBeGreaterThanOrEqual(out[i - 1]);
    });

    it('turns a stray NaN / Infinity into silence instead of poisoning the stream, in every lane position', () => {
        const x = configured(0.8, 1);
        const input = new Float32Array(BLOCK).fill(0.5);
        // Positions 10 / 20 / 30 fall in different f32x4 lanes; 127 is the last lane of the last vector.
        input[10] = NaN;
        input[20] = Infinity;
        input[30] = -Infinity;
        input[127] = NaN;
        const out = run(x, input);
        for (const v of out) expect(Number.isFinite(v)).toBe(true);
        for (const i of [10, 20, 30, 127]) expect(out[i], `frame ${i}`).toBe(0);
        expect(out[40]).toBeGreaterThan(0.5);
        // Finite but huge input saturates to full scale rather than overflowing to NaN or cancelling to 0.
        const huge = run(configured(1, 1), new Float32Array([3e38, -3e38, 1e-38, 0, 5, -5, 0.1, -0.1]));
        for (const v of huge) expect(Number.isFinite(v)).toBe(true);
        expect(huge[0]).toBeCloseTo(1, 5);
        expect(huge[1]).toBeCloseTo(-1, 5);
    });

    it('clamps drive / mix to 0-1', () => {
        const input = sine(100, 0.5, BLOCK);
        expect(Array.from(run(configured(5, 7), input))).toEqual(Array.from(run(configured(1, 1), input)));
        expect(Array.from(run(configured(-3, -3), input))).toEqual(Array.from(run(configured(0, 0), input)));
    });

    it('cdst_process clamps a block longer than its buffer, and a negative count to zero', () => {
        const x = configured(0.5, 1);
        expect(x.cdst_process(1025)).toBe(1024);
        expect(x.cdst_process(0)).toBe(0);
        expect(x.cdst_process(-3)).toBe(0);
    });

    it('an unconfigured distortion is an identity (the worklet never runs one, but it must not be garbage)', () => {
        const x = instance();
        const input = lcgNoise(3, 300);
        expect(Array.from(run(x, input))).toEqual(Array.from(input));
    });
});

describe('same curve as the WASM OSC distortion', () => {
    const wam = new WebAssembly.Module(new Uint8Array(readFileSync(WAM_WASM)));

    function wamRun(drive: number, mix: number, signal: Float32Array): Float32Array {
        const w = new WebAssembly.Instance(wam, {}).exports as unknown as WamDistortionExports;
        expect(w.configureDistortion(drive, mix)).toBe(1);
        const inp = new Float32Array(w.memory.buffer, w.inPtr(), w.maxFrames());
        const out = new Float32Array(w.memory.buffer, w.outPtr(), w.maxFrames());
        const result = new Float32Array(signal.length);
        for (let at = 0; at < signal.length; at += BLOCK) {
            const n = Math.min(BLOCK, signal.length - at);
            inp.set(signal.subarray(at, at + n));
            w.processDistortion(n);
            result.set(out.subarray(0, n), at);
        }
        return result;
    }

    it.each([
        [0, 1], [0.15, 1], [0.4, 1], [0.7, 0.5], [1, 1], [1, 0.25], [0.5, 0],
    ] as const)('drive %d mix %d: noise through the C++ and WASM OSC kernels agrees to f32 rounding', (drive, mix) => {
        const noise = lcgNoise(99, 6000);
        for (let i = 0; i < noise.length; i++) noise[i] *= 1.4; // past full scale too
        const cpp = run(configured(drive, mix), noise);
        const other = wamRun(drive, mix, noise);
        let worst = 0;
        for (let i = 0; i < noise.length; i++) worst = Math.max(worst, Math.abs(cpp[i] - other[i]));
        // The AssemblyScript kernel is f64 inside, this one f32: what is left is f32 rounding.
        expect(worst, `drive=${drive} mix=${mix}`).toBeLessThan(2e-6);
    });
});

describe('block handling', () => {
    it('does not depend on how the stream is chopped when the knobs are steady (bit-exact)', () => {
        const input = sine(220, 0.7, 2048);
        const whole = run(configured(0.6, 0.8), input, [1024]);
        for (const sizes of [[128], [1], [37, 211, 5], [1000, 24], [3, 4, 5]]) {
            expect(Array.from(run(configured(0.6, 0.8), input, sizes)), JSON.stringify(sizes)).toEqual(Array.from(whole));
        }
    });

    it('ramps a knob move across the block instead of stepping', () => {
        const x = configured(0, 1);
        run(x, new Float32Array(BLOCK).fill(0.05)); // primed at drive 0
        x.cdst_configure(1, 1);
        const out = run(x, new Float32Array(BLOCK).fill(0.05));
        const flat = run(configured(0, 1), new Float32Array(BLOCK).fill(0.05))[0];
        const hard = run(configured(1, 1), new Float32Array(BLOCK).fill(0.05))[0];
        expect(out[0]).toBeCloseTo(flat, 5);
        expect(out[BLOCK - 1]).toBeGreaterThan(out[0]);
        expect(out[BLOCK - 1]).toBeLessThan(hard);
        for (let i = 1; i < BLOCK; i++) expect(out[i]).toBeGreaterThanOrEqual(out[i - 1]); // no step, no overshoot
        // The next block is at the target.
        expect(run(x, new Float32Array(BLOCK).fill(0.05))[0]).toBeCloseTo(hard, 5);
    });

    it('a reset primes the next block at its target (a new note does not glide in from the last)', () => {
        const x = configured(0, 1);
        run(x, new Float32Array(BLOCK).fill(0.05));
        x.cdst_configure(1, 1);
        x.cdst_reset();
        const out = run(x, new Float32Array(BLOCK).fill(0.05));
        const hard = run(configured(1, 1), new Float32Array(BLOCK).fill(0.05))[0];
        expect(out[0]).toBeCloseTo(hard, 5);
    });

    it('writes only its buffer and one small state block: never the oscillator, filter or residual tables', () => {
        const x = configured(0.9, 0.7);
        const mem = new Uint8Array(x.memory.buffer);
        const lo = x.cdst_buf_ptr();
        const hi = lo + x.cosc_max_frames() * 4;
        const snapshot = mem.slice();
        run(x, lcgNoise(5, 3000));
        const changed: number[] = [];
        for (let i = 0; i < mem.length; i++) {
            if ((i < lo || i >= hi) && mem[i] !== snapshot[i]) changed.push(i);
        }
        // The Shaper's ramp state: two floats and the primed flag. The linker may place its
        // fields apart (the ones that start at 1.0 are initialised data, the zeros are bss), so
        // this counts bytes rather than assuming one block.
        expect(changed.length).toBeGreaterThan(0);
        expect(changed.length).toBeLessThanOrEqual(16);
        const n = x.cosc_max_frames() * 4;
        for (const other of [x.cosc_freq_ptr(), x.cosc_out_ptr(), x.cflt_buf_ptr()]) {
            expect(changed.some((i) => i >= other && i < other + n), `wrote into ${other}`).toBe(false);
        }
    });

    it('the oscillator, the filter and the distortion in ONE instance do not disturb each other', () => {
        const all = instantiateCppOsc(module, RATE);
        expect(all.cflt_configure(RATE, 1200, 3, CPP_FILTER_TYPE_ID.lp)).toBe(1);
        expect(all.cdst_configure(0.8, 1)).toBe(1);
        new Float32Array(all.memory.buffer, all.cosc_freq_ptr(), 1)[0] = 330;
        const out = new Float32Array(all.memory.buffer, all.cosc_out_ptr(), 1024);
        const fbuf = new Float32Array(all.memory.buffer, all.cflt_buf_ptr(), 1024);
        const dbuf = buffer(all);
        const input = sine(700, 0.9, 2048);
        const osc: number[] = [];
        const dist: number[] = [];
        for (let at = 0; at < 2048; at += BLOCK) {
            all.cosc_render(CPP_OSC_SHAPE_ID.saw, BLOCK, 0);
            osc.push(...out.subarray(0, BLOCK));
            fbuf.set(input.subarray(at, at + BLOCK)); // the filter's buffer is filled and left alone
            dbuf.set(input.subarray(at, at + BLOCK));
            all.cdst_process(BLOCK);
            dist.push(...dbuf.subarray(0, BLOCK));
        }
        expect(dist).toEqual(Array.from(run(configured(0.8, 1), input)));
        expect(Array.from(fbuf.subarray(0, BLOCK))).toEqual(Array.from(input.subarray(2048 - BLOCK))); // unfiltered, untouched
        const alone = instantiateCppOsc(module, RATE);
        new Float32Array(alone.memory.buffer, alone.cosc_freq_ptr(), 1)[0] = 330;
        const aloneOut = new Float32Array(alone.memory.buffer, alone.cosc_out_ptr(), 1024);
        const expected: number[] = [];
        for (let at = 0; at < 2048; at += BLOCK) {
            alone.cosc_render(CPP_OSC_SHAPE_ID.saw, BLOCK, 0);
            expected.push(...aloneOut.subarray(0, BLOCK));
        }
        expect(osc).toEqual(expected);
    });
});

/* ---- the processor, driven the way the audio thread drives it ---- */

class FakePort {
    posted: Array<{ type: string; [k: string]: unknown }> = [];
    onmessage: ((e: { data: unknown }) => void) | null = null;
    postMessage(m: { type: string }) {
        this.posted.push(m);
    }
}
type Processor = {
    port: FakePort;
    process: (
        inputs: Float32Array[][],
        outputs: Float32Array[][],
        parameters: Record<string, Float32Array>,
    ) => boolean;
};
type ProcessorCtor = new (options: { processorOptions: { module: unknown } }) => Processor;
const g = globalThis as unknown as {
    sampleRate?: number;
    AudioWorkletProcessor?: unknown;
    registerProcessor?: (name: string, ctor: ProcessorCtor) => void;
};
let Ctor: ProcessorCtor;

describe('cpp-distortion-processor on the real kernel', () => {
    beforeAll(async () => {
        g.AudioWorkletProcessor = class {
            readonly port = new FakePort();
        };
        g.registerProcessor = (name, ctor) => {
            if (name === CPP_DISTORTION_PROCESSOR) Ctor = ctor;
        };
        g.sampleRate = RATE;
        await import('../cpp-distortion-processor');
    });

    const params = (drive: number, mix: number) => ({
        drive: new Float32Array([drive]),
        mix: new Float32Array([mix]),
    });

    function stream(node: Processor, input: Float32Array, p: Record<string, Float32Array>): Float32Array {
        const result = new Float32Array(input.length);
        for (let at = 0; at < input.length; at += BLOCK) {
            const out = new Float32Array(BLOCK);
            expect(node.process([[input.subarray(at, at + BLOCK)]], [[out]], p)).toBe(true);
            result.set(out, at);
        }
        return result;
    }

    it('instantiates synchronously from processorOptions and reports ready', () => {
        const node = new Ctor({ processorOptions: { module } });
        expect(node.port.posted).toEqual([{ type: 'ready', maxFrames: 1024 }]);
    });

    it('reports an error, and stays silent, when it is not given a module', () => {
        const node = new Ctor({ processorOptions: { module: undefined } });
        expect(node.port.posted[0]).toMatchObject({ type: 'error' });
        const out = new Float32Array(BLOCK);
        expect(node.process([[new Float32Array(BLOCK).fill(1)]], [[out]], params(1, 1))).toBe(true);
        expect(peak(out)).toBe(0);
    });

    it('refuses a module that is not cpp_osc.wasm (no cdst_* exports), silent, with the reason', () => {
        // rust_osc.wasm is another engine's module: it must not be run as the C++ distortion.
        const other = new WebAssembly.Module(new Uint8Array(readFileSync(RUST_WASM)));
        const node = new Ctor({ processorOptions: { module: other } });
        expect(node.port.posted[0]?.type).toBe('error');
        expect(String(node.port.posted[0]?.reason)).toContain('cdst_');
        const out = new Float32Array(BLOCK);
        node.process([[new Float32Array(BLOCK).fill(0.5)]], [[out]], params(1, 1));
        expect(peak(out)).toBe(0);
    });

    it.each([['SIMD', module], ['scalar', scalarModule]] as const)('%s build: shapes a stream exactly like the bare kernel', (_build, m) => {
        const input = sine(150, 0.9, 4096);
        const viaProcessor = stream(new Ctor({ processorOptions: { module: m } }), input, params(0.7, 0.9));
        expect(Array.from(viaProcessor)).toEqual(Array.from(run(configured(0.7, 0.9, m), input)));
        expect(peak(viaProcessor)).toBeGreaterThan(0.5);
    });

    it('is silent rather than passing raw audio when its knobs are refused', () => {
        const node = new Ctor({ processorOptions: { module } });
        const out = new Float32Array(BLOCK);
        node.process([[new Float32Array(BLOCK).fill(0.5)]], [[out]], params(NaN, 1));
        expect(peak(out)).toBe(0);
    });

    it('outputs nothing with no input, and primes the next note at its own settings', () => {
        const node = new Ctor({ processorOptions: { module } });
        const note = new Float32Array(BLOCK).fill(0.05);
        stream(node, note, params(0, 1));
        const gap = new Float32Array(BLOCK);
        expect(node.process([[]], [[gap]], params(1, 1))).toBe(true);
        expect(peak(gap)).toBe(0);
        const first = new Float32Array(BLOCK);
        node.process([[note]], [[first]], params(1, 1));
        expect(first[0]).toBeCloseTo(run(configured(1, 1), note)[0], 5);
    });

    it('stops (returns false) once disposed', () => {
        const node = new Ctor({ processorOptions: { module } });
        node.port.onmessage?.({ data: { type: 'dispose' } });
        expect(node.process([[new Float32Array(BLOCK)]], [[new Float32Array(BLOCK)]], params(0.5, 1))).toBe(false);
    });

    describe('the offline kernel (a bounce)', () => {
        function live(input: Float32Array, m: WebAssembly.Module, drive: number, mix: number): Float32Array {
            const result = new Float32Array(input.length);
            const node = new Ctor({ processorOptions: { module: m } });
            const p = params(drive, mix);
            for (let at = 0; at < input.length; at += BLOCK) {
                const n = Math.min(BLOCK, input.length - at);
                const out = new Float32Array(BLOCK);
                const inBlock = new Float32Array(BLOCK);
                inBlock.set(input.subarray(at, at + n));
                node.process([[inBlock]], [[out]], p);
                result.set(out.subarray(0, n), at);
            }
            return result;
        }

        it("is the live processor's output bit for bit, on either build of the module", () => {
            const input = sine(173, 0.85, 5000); // not a multiple of the quantum: a short last block too
            const whole = Math.floor(input.length / BLOCK) * BLOCK;
            for (const m of [module, scalarModule]) {
                const offline = distortNoteOffline({
                    kernel: createCppDistortionKernel(m),
                    samples: input,
                    params: { distortionDrive: 0.65, distortionMix: 0.75 },
                });
                // The live quantum is always 128 frames; compare on the whole quanta.
                expect(Array.from(offline.subarray(0, whole))).toEqual(Array.from(live(input, m, 0.65, 0.75).subarray(0, whole)));
            }
        });

        it('a bounce on the SIMD build equals a bounce on the scalar twin, every sample', () => {
            const input = lcgNoise(2024, 3000);
            const params2 = { distortionDrive: 0.9, distortionMix: 0.6 };
            const a = distortNoteOffline({ kernel: createCppDistortionKernel(module), samples: input, params: params2 });
            const b = distortNoteOffline({ kernel: createCppDistortionKernel(scalarModule), samples: input, params: params2 });
            expect(Array.from(a)).toEqual(Array.from(b));
        });

        it("refuses a module that is not the distortion's (no cdst_* exports), with the reason", () => {
            const rust = new WebAssembly.Module(new Uint8Array(readFileSync(RUST_WASM)));
            expect(() => createCppDistortionKernel(rust)).toThrow(/cdst_\* exports/);
        });
    });
});
