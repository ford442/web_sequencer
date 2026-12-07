/**
 * The "C++ distortion" (#1663) on the real public/cpp_osc.wasm and its scalar twin
 * public/cpp_osc_scalar.wasm.
 *
 * Integration tier: needs `pnpm run build:wasm:cpp` (or `build:native`); a missing
 * binary fails the tier closed.
 *
 *   1. Module contract: the distortion exports are in the module the cpp-*
 *      oscillator and the C++ filter run from, with no imports, fixed memory and
 *      a buffer of its own.
 *   2. The curve: the Padé [7/6] tanh the kernel documents (checked against an
 *      f64 model of the same formula, and against the real tanh), odd, monotonic,
 *      zero in is zero out, a full-scale input leaves at full scale at every drive.
 *   3. The law: gain 24^drive, so the small-signal gain is a straight line in dB
 *      (the WASM OSC / Rust law is linear in gain); odd harmonics only, no DC, and
 *      not the sound the Padé [3/2] clip of those kernels makes at the same knob.
 *   4. SIMD == scalar: the -msimd128 build and the scalar twin agree to the bit,
 *      through ramps, odd block sizes, and non-finite input.
 *   5. It shapes ANY oscillator: the C++ kernel's own wave, a plain sine and a
 *      C++-filtered signal; oscillator, filter and distortion in one instance stay apart.
 *   6. Block handling: chopping-independent, knobs ramp, bad arguments are
 *      refused, MIX 0 is the input bit for bit.
 *   7. cpp-distortion-processor, run block by block as the audio thread would,
 *      and the offline bounce: both equal the kernel run alone, bit for bit.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkCppOscModule } from '../../../tools/check_cpp_osc_module.mjs';
import { CPP_OSC_SHAPE_ID, instantiateCppOsc, type CppOscInstance } from '../cppOsc';
import { CPP_FILTER_TYPE_ID, instantiateCppFilter } from '../cppFilter';
import {
    CPP_DISTORTION_ABI_VERSION,
    CPP_DISTORTION_PROCESSOR,
    CPP_DISTORTION_REQUIRED_EXPORTS,
    instantiateCppDistortion,
    type CppDistortionExports,
} from '../cppDistortion';
import { createDistortionKernel, distortNoteOffline } from '../../audio/offline/OfflineDistortionStage';

const SIMD_WASM = join(__dirname, '../../../public/cpp_osc.wasm');
const SCALAR_WASM = join(__dirname, '../../../public/cpp_osc_scalar.wasm');
const RATE = 48000;
const BLOCK = 128;

const simdBytes = new Uint8Array(readFileSync(SIMD_WASM));
const scalarBytes = new Uint8Array(readFileSync(SCALAR_WASM));
const module = new WebAssembly.Module(simdBytes);
const scalarModule = new WebAssembly.Module(scalarBytes);

const instance = (m: WebAssembly.Module = module): CppDistortionExports => instantiateCppDistortion(m);

const buffer = (x: CppDistortionExports): Float32Array =>
    new Float32Array(x.memory.buffer, x.cdst_buf_ptr(), x.cosc_max_frames());

function configured(drive: number, mix: number, m: WebAssembly.Module = module): CppDistortionExports {
    const x = instance(m);
    expect(x.cdst_configure(drive, mix)).toBe(1);
    return x;
}

/** Stream `signal` through the kernel in `sizes`-sized chunks (repeating). */
function run(x: CppDistortionExports, signal: Float32Array, sizes: number[] = [BLOCK]): Float32Array {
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

const sine = (f: number, frames: number, amp = 1): Float32Array =>
    Float32Array.from({ length: frames }, (_, i) => amp * Math.sin((2 * Math.PI * f * i) / RATE));

/** Power of one bin of a one-second signal (Goertzel). */
function binPower(x: Float32Array, hz: number): number {
    const w = (2 * Math.PI * hz) / x.length;
    const c = 2 * Math.cos(w);
    let s1 = 0;
    let s2 = 0;
    for (const v of x) {
        const s0 = v + c * s1 - s2;
        s2 = s1;
        s1 = s0;
    }
    return s1 * s1 + s2 * s2 - c * s1 * s2;
}

/** The documented shape (emscripten/cpp_osc.cpp `distShape`): Padé [7/6] of tanh, held at |x| = 4.5. */
function padeTanh(x: number): number {
    const c = Math.max(-4.5, Math.min(4.5, x));
    const c2 = c * c;
    return (c * (135135 + c2 * (17325 + c2 * (378 + c2)))) / (135135 + c2 * (62370 + c2 * (3150 + 28 * c2)));
}

/** The documented law, in f64: gain 24^drive, normalised to a full-scale swing, mixed with the dry. */
function model(x: number, drive: number, mix: number): number {
    const g = 24 ** drive;
    return (1 - mix) * x + mix * (padeTanh(g * x) / padeTanh(g));
}

/** The WASM OSC / Rust soft clip (Padé [3/2] tanh, gain linear in drive): the curve this one is not. */
function padeShape(x: number, drive: number): number {
    const clip = (v: number) => {
        const c = Math.max(-3, Math.min(3, v));
        return (c * (27 + c * c)) / (27 + 9 * c * c);
    };
    const g = 1 + drive * 23;
    return clip(g * x) / clip(g);
}

describe('module contract', () => {
    it.each([
        ['simd', simdBytes],
        ['scalar', scalarBytes],
    ] as const)('passes the release gate as the %s build: the distortion is part of the one cpp_osc surface', (variant, bytes) => {
        expect(checkCppOscModule(bytes, { variant })).toEqual([]);
    });

    it('imports nothing and exports the distortion surface the worklet requires', () => {
        for (const m of [module, scalarModule]) {
            expect(WebAssembly.Module.imports(m)).toEqual([]);
            const names = new Set(WebAssembly.Module.exports(m).map((e) => e.name));
            for (const name of CPP_DISTORTION_REQUIRED_EXPORTS) expect(names.has(name), name).toBe(true);
        }
    });

    it('is ABI-compatible with the processor and keeps fixed, non-shared memory', () => {
        const x = instance();
        expect(x.cosc_abi_version()).toBe(CPP_DISTORTION_ABI_VERSION);
        expect(x.memory.buffer).toBeInstanceOf(ArrayBuffer);
        expect(() => x.memory.grow(1)).toThrow();
    });

    it('keeps its buffer inside memory and apart from the oscillator and filter buffers', () => {
        const x = instance() as CppDistortionExports & CppOscInstance;
        const n = x.cosc_max_frames() * 4;
        const d = x.cdst_buf_ptr();
        expect(d + n).toBeLessThanOrEqual(x.memory.buffer.byteLength);
        for (const other of [x.cosc_freq_ptr(), x.cosc_out_ptr(), x.cflt_buf_ptr()]) {
            expect(d + n <= other || other + n <= d, `overlaps ${other}`).toBe(true);
        }
    });
});

describe('the curve: Padé [7/6] tanh, normalised', () => {
    it('the shape is tanh: within 4.3e-5 of it up to the hold, then held just under 1', () => {
        let worst = 0;
        for (let x = -4.5; x <= 4.5; x += 0.001) worst = Math.max(worst, Math.abs(padeTanh(x) - Math.tanh(x)));
        expect(worst).toBeLessThan(4.3e-5);
        expect(padeTanh(10)).toBe(padeTanh(4.5));
        expect(padeTanh(4.5)).toBeLessThan(1);
    });

    it.each([0, 0.3, 0.7, 1])('drive %d: every sample is the documented law (f32 rounding apart)', (drive) => {
        for (const v of [-1, -0.7, -0.25, -0.05, 0, 0.003, 0.1, 0.4, 0.9, 1]) {
            const out = run(configured(drive, 1), new Float32Array([v]));
            expect(out[0], `x=${v}`).toBeCloseTo(model(Math.fround(v), Math.fround(drive), 1), 5);
        }
    });

    it('is odd (bit for bit), monotonic and bounded; zero in is zero out', () => {
        const xs = Float32Array.from({ length: 1001 }, (_, i) => (i - 500) / 500);
        for (const drive of [0, 0.4, 1]) {
            const y = run(configured(drive, 1), xs);
            for (let i = 0; i < 500; i++) expect(y[i], `drive ${drive} x=${xs[i]}`).toBe(-y[1000 - i]);
            for (let i = 1; i < y.length; i++) expect(y[i]).toBeGreaterThanOrEqual(y[i - 1]);
            expect(y[500]).toBe(0);
            expect(Math.max(...y.map(Math.abs))).toBeLessThanOrEqual(1);
        }
    });

    it('a full-scale input leaves at full scale at every drive: DRIVE thickens the sound, it does not just make it louder', () => {
        for (const drive of [0, 0.25, 0.5, 0.75, 1]) {
            const [pos, neg] = run(configured(drive, 1), new Float32Array([1, -1]));
            expect(pos, `drive ${drive}`).toBeCloseTo(1, 6);
            expect(neg, `drive ${drive}`).toBeCloseTo(-1, 6);
        }
    });

    it('stays within f32 rounding of the true tanh law wherever the shape is not held (drive 0: |g x| <= 1)', () => {
        for (let x = -1; x <= 1; x += 0.01) {
            const want = Math.tanh(x) / Math.tanh(1);
            expect(run(configured(0, 1), new Float32Array([x]))[0]).toBeCloseTo(want, 4);
        }
    });
});

describe('the law: gain 24^drive, a distinct sound', () => {
    const settle = 8000;
    const shaped = (drive: number) => run(configured(drive, 1), sine(375, settle + RATE, 0.8)).subarray(settle);

    it('the small-signal gain is a straight line in dB over the knob (the other kernels\' is linear in gain)', () => {
        // Tiny input, so the shape is its own slope: out / x = g / shape(g); undo the normalisation to read g.
        const effectiveGainDb = (drive: number) => {
            const x = 1e-4;
            const y = run(configured(drive, 1), new Float32Array([x]))[0];
            return 20 * Math.log10((y / x) * padeTanh(24 ** drive));
        };
        const top = 20 * Math.log10(24);
        for (const drive of [0, 0.2, 0.5, 0.8, 1]) {
            expect(effectiveGainDb(drive), `drive ${drive}`).toBeCloseTo(top * drive, 1);
        }
        // A quarter of the way up the knob the Padé [3/2] clip (gain 1 + 23 drive) already has 16.6 dB, this one 6.9 dB.
        expect(20 * Math.log10(1 + 23 * 0.25)).toBeGreaterThan(top * 0.25 + 3);
    });

    it.each([0.2, 0.6, 1])('drive %d: odd harmonics only: the 3rd is there, the 2nd and DC are not', (drive) => {
        const y = shaped(drive);
        const h1 = binPower(y, 375);
        const h2 = binPower(y, 750);
        const h3 = binPower(y, 1125);
        expect(10 * Math.log10(h2 / h1), 'second harmonic').toBeLessThan(-90);
        expect(10 * Math.log10(h3 / h1), 'third harmonic').toBeGreaterThan(-60);
        expect(Math.abs(y.reduce((s, v) => s + v, 0) / y.length)).toBeLessThan(1e-6);
    });

    it('more drive is more harmonics, and it is more than the Padé [3/2] clip makes at the same knob', () => {
        const thd = (y: Float32Array) => {
            let h = 0;
            for (let k = 3; k <= 9; k += 2) h += binPower(y, 375 * k);
            return h / binPower(y, 375);
        };
        const [lo, mid, hi] = [thd(shaped(0)), thd(shaped(0.5)), thd(shaped(1))];
        expect(lo).toBeLessThan(mid);
        expect(mid).toBeLessThan(hi);
        const rust = Float32Array.from(sine(375, RATE, 0.8), (v) => padeShape(v, 0.5));
        // Exponential law: at half drive the gain is 4.9x here and 12.5x there, so the other clip
        // is the more driven one — the two are different sounds on the same knob.
        expect(Math.abs(thd(shaped(0.5)) - thd(rust))).toBeGreaterThan(1e-3);
    });
});

describe('SIMD == scalar (BUILD_NOTES#cpp-osc)', () => {
    const noise = (frames: number, seed = 12345): Float32Array => {
        let s = seed;
        return Float32Array.from({ length: frames }, () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x40000000) - 1);
    };
    const bits = (a: Float32Array) => Array.from(new Uint32Array(a.buffer, a.byteOffset, a.length));

    it.each([
        [0, 1], [0.37, 1], [0.8, 0.5], [1, 1], [1, 0],
    ])('drive %d mix %d: the two builds produce the same bits, whatever the block sizes', (drive, mix) => {
        const input = Float32Array.from(noise(5000), (v, i) => v * 1.4 * Math.sin(i * 0.001) + 0.3 * Math.sin(i * 0.2));
        for (const sizes of [[BLOCK], [1, 2, 3, 5, 7, 31, 128, 1000, 33], [1024]]) {
            const a = run(configured(drive, mix, module), input, sizes);
            const b = run(configured(drive, mix, scalarModule), input, sizes);
            expect(bits(a), `blocks ${sizes.join(",")}`).toEqual(bits(b));
        }
    });

    it('agree through a ramp (the knobs move between blocks) and through non-finite and extreme input', () => {
        const input = noise(4096);
        input.set([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 3.4e38, -3.4e38, 1e-40, -0], 100);
        const play = (m: WebAssembly.Module) => {
            const x = configured(0.1, 1, m);
            const out: Float32Array[] = [];
            for (let at = 0; at < input.length; at += BLOCK) {
                if (at % (4 * BLOCK) === 0) expect(x.cdst_configure(((at / BLOCK) % 7) / 6, 0.2 + ((at / BLOCK) % 5) / 6)).toBe(1);
                out.push(run(x, input.subarray(at, at + BLOCK)));
            }
            return out.flatMap((o) => bits(o));
        };
        expect(play(module)).toEqual(play(scalarModule));
    });
});

describe('shapes any oscillator', () => {
    it('the C++ kernel\'s own waves, rendered in the SAME instance, without disturbing them', () => {
        const x = instantiateCppOsc(module, RATE);
        expect(x.cdst_configure(0.7, 1)).toBe(1);
        const max = x.cosc_max_frames();
        const freq = new Float32Array(x.memory.buffer, x.cosc_freq_ptr(), max);
        const out = new Float32Array(x.memory.buffer, x.cosc_out_ptr(), max);
        const dbuf = new Float32Array(x.memory.buffer, x.cdst_buf_ptr(), max);
        for (const [shapeName, shape] of Object.entries(CPP_OSC_SHAPE_ID)) {
            const solo = instantiateCppOsc(module, RATE);
            const soloOut = new Float32Array(solo.memory.buffer, solo.cosc_out_ptr(), max);
            new Float32Array(solo.memory.buffer, solo.cosc_freq_ptr(), max)[0] = 110;
            solo.cosc_reset(0);
            solo.cosc_render(shape, BLOCK, 0);

            freq[0] = 110;
            x.cosc_reset(0);
            x.cosc_render(shape, BLOCK, 0);
            const rendered = out.slice(0, BLOCK);
            expect(Array.from(rendered), shapeName).toEqual(Array.from(soloOut.subarray(0, BLOCK)));
            dbuf.set(rendered);
            x.cdst_reset();
            x.cdst_process(BLOCK);
            const want = run(configured(0.7, 1), rendered);
            expect(Array.from(dbuf.subarray(0, BLOCK)), shapeName).toEqual(Array.from(want));
            // The oscillator's output was not touched by the distortion.
            expect(Array.from(out.subarray(0, BLOCK))).toEqual(Array.from(rendered));
        }
    });

    it('a C++-filtered signal, filter and distortion each in their own instance', () => {
        const f = instantiateCppFilter(module);
        expect(f.cflt_configure(RATE, 1200, 2, CPP_FILTER_TYPE_ID.lp)).toBe(1);
        const fb = new Float32Array(f.memory.buffer, f.cflt_buf_ptr(), f.cosc_max_frames());
        const input = sine(220, 4096, 0.9);
        const filtered = new Float32Array(input.length);
        for (let at = 0; at < input.length; at += BLOCK) {
            fb.set(input.subarray(at, at + BLOCK));
            f.cflt_process(BLOCK);
            filtered.set(fb.subarray(0, BLOCK), at);
        }
        const y = run(configured(0.5, 1), filtered);
        expect(y.every(Number.isFinite)).toBe(true);
        expect(y.some((v, i) => Math.abs(v - filtered[i]) > 1e-2)).toBe(true);
    });
});

describe('block handling', () => {
    const input = sine(311, 6000, 0.9);

    it('does not depend on how the stream is chopped into blocks, once the knobs stand still (bit-exact)', () => {
        const a = run(configured(0.6, 0.7), input, [BLOCK]);
        const b = run(configured(0.6, 0.7), input, [1, 7, 128, 1000, 33]);
        expect(Array.from(b)).toEqual(Array.from(a));
    });

    it('MIX 0 is the input bit for bit, whatever the drive', () => {
        expect(Array.from(run(configured(1, 0), input))).toEqual(Array.from(input));
    });

    it('a knob move ramps across the next block instead of jumping: gain and mix linearly from where the last block ended', () => {
        // Drive 0 -> 1 and mix 0.2 -> 1: the block after the move starts exactly at the old knobs.
        const x = configured(0, 0.2);
        const both = sine(440, 2 * BLOCK, 0.8);
        run(x, both.subarray(0, BLOCK));
        expect(x.cdst_configure(1, 1)).toBe(1);
        const ramped = run(x, both.subarray(BLOCK));
        expect(ramped[0]).toBeCloseTo(model(both[BLOCK], 0, 0.2), 6);
        for (let i = 0; i < BLOCK; i++) {
            const g = 1 + ((24 - 1) * i) / BLOCK; // gain ramps linearly in gain (the knob's law is exponential at rest)
            const m = 0.2 + (0.8 * i) / BLOCK;
            const v = both[BLOCK + i];
            const want = (1 - m) * v + m * (padeTanh(g * v) / padeTanh(g));
            expect(ramped[i], `sample ${i}`).toBeCloseTo(want, 4);
        }
        // ...and the block after that is at the new knobs outright.
        const settled = run(x, both.subarray(0, BLOCK));
        for (const i of [10, 50, 100]) expect(settled[i], `sample ${i}`).toBeCloseTo(model(both[i], 1, 1), 6);
    });

    it('cdst_reset() makes the next block start at its targets instead of ramping from the last note', () => {
        const x = configured(0, 0);
        run(x, sine(440, BLOCK, 0.8));
        expect(x.cdst_configure(1, 1)).toBe(1);
        x.cdst_reset();
        const first = run(x, sine(440, BLOCK, 0.8));
        expect(Array.from(first)).toEqual(Array.from(run(configured(1, 1), sine(440, BLOCK, 0.8))));
    });

    it('refuses unusable configuration and keeps shaping with the previous knobs', () => {
        const x = configured(0.4, 1);
        expect(x.cdst_configure(Number.NaN, 1)).toBe(0);
        expect(x.cdst_configure(0.4, Number.POSITIVE_INFINITY)).toBe(0);
        expect(x.cdst_configure(Number.NEGATIVE_INFINITY, 0)).toBe(0);
        expect(Array.from(run(x, input))).toEqual(Array.from(run(configured(0.4, 1), input)));
    });

    it('clamps out-of-range knobs to 0-1 rather than refusing them', () => {
        expect(Array.from(run(configured(5, -3), input))).toEqual(Array.from(run(configured(1, 0), input)));
        expect(Array.from(run(configured(-2, 7), input))).toEqual(Array.from(run(configured(0, 1), input)));
    });

    it('clamps a block longer than its buffer; an unconfigured stage is an identity; non-finite input is silenced', () => {
        const x = instance();
        expect(x.cdst_process(5000)).toBe(x.cosc_max_frames());
        expect(x.cdst_process(-3)).toBe(0);
        expect(Array.from(run(x, input.subarray(0, 256)))).toEqual(Array.from(input.subarray(0, 256)));
        const y = configured(0.5, 1);
        const out = run(y, new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.5]));
        expect(Array.from(out.subarray(0, 3))).toEqual([0, 0, 0]);
        expect(out[3]).toBeCloseTo(model(0.5, 0.5, 1), 6);
    });

    it('huge finite input is held at the rails, not turned into NaN', () => {
        const out = run(configured(1, 1), new Float32Array([3.4e38, -3.4e38, 1e30]));
        expect(Array.from(out)).toEqual([1, -1, 1]);
    });

    it('has no memory of the signal: silence in is silence out, at once', () => {
        const x = configured(1, 1);
        run(x, sine(100, 2048, 0.9));
        expect(Array.from(run(x, new Float32Array(300)))).toEqual(new Array(300).fill(0));
    });
});

class FakePort {
    posted: Array<{ type: string; reason?: string; maxFrames?: number }> = [];
    onmessage: ((e: { data: unknown }) => void) | null = null;
    postMessage(m: { type: string }) {
        this.posted.push(m);
    }
}
type Processor = {
    port: FakePort;
    process(i: Float32Array[][], o: Float32Array[][], p: Record<string, Float32Array>): boolean;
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

    it('runs the scalar twin too: the same module under another name is the same node', () => {
        const node = new Ctor({ processorOptions: { module: scalarModule } });
        expect(node.port.posted).toEqual([{ type: 'ready', maxFrames: 1024 }]);
        const input = sine(523, 2048, 0.8);
        expect(Array.from(stream(node, input, params(0.65, 0.9))))
            .toEqual(Array.from(run(configured(0.65, 0.9), input)));
    });

    it('refuses a module that is not cpp_osc.wasm (no cdst_* exports), silent, with the reason', () => {
        const other = new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
        const node = new Ctor({ processorOptions: { module: other } });
        expect(node.port.posted[0]?.type).toBe('error');
        expect(String(node.port.posted[0]?.reason)).toContain('cdst_');
        expect(stream(node, sine(440, 512), params(0.5, 1)).every((v) => v === 0)).toBe(true);
    });

    it('the worklet output is the kernel run alone, bit for bit', () => {
        const node = new Ctor({ processorOptions: { module } });
        const input = sine(523, 4096, 0.8);
        expect(Array.from(stream(node, input, params(0.65, 0.9))))
            .toEqual(Array.from(run(configured(0.65, 0.9), input)));
    });

    it('outputs silence with no source connected, and starts at its knobs when one arrives', () => {
        const node = new Ctor({ processorOptions: { module } });
        const p = params(0.9, 1);
        stream(node, sine(900, 1024), p);
        const out = new Float32Array(BLOCK);
        node.process([[]], [[out]], p);
        expect(out.every((v) => v === 0)).toBe(true);
        expect(Array.from(stream(node, sine(900, 1024), p)))
            .toEqual(Array.from(run(configured(0.9, 1), sine(900, 1024))));
    });

    it('follows a knob automation: the node and the kernel agree after the move', () => {
        const node = new Ctor({ processorOptions: { module } });
        const input = sine(440, 4 * BLOCK, 0.8);
        const first = stream(node, input.subarray(0, 2 * BLOCK), params(0.2, 0.5));
        const second = stream(node, input.subarray(2 * BLOCK), params(0.9, 1));
        const x = configured(0.2, 0.5);
        expect(Array.from(first)).toEqual(Array.from(run(x, input.subarray(0, 2 * BLOCK))));
        expect(x.cdst_configure(0.9, 1)).toBe(1);
        expect(Array.from(second)).toEqual(Array.from(run(x, input.subarray(2 * BLOCK))));
    });

    it('stops (returns false) once disposed', () => {
        const node = new Ctor({ processorOptions: { module } });
        node.port.onmessage?.({ data: { type: 'dispose' } });
        expect(node.process([[new Float32Array(BLOCK)]], [[new Float32Array(BLOCK)]], params(0.5, 1))).toBe(false);
    });

    it('the offline bounce equals the live node, bit for bit, on both builds', () => {
        for (const m of [module, scalarModule]) {
            const node = new Ctor({ processorOptions: { module: m } });
            const input = sine(196, 5120, 0.85);
            const live = stream(node, input, params(0.7, 0.8));
            const offline = distortNoteOffline({
                kernel: createDistortionKernel(m, 'cpp', RATE),
                samples: input,
                params: { distortionDrive: 0.7, distortionMix: 0.8 },
            });
            expect(Array.from(offline)).toEqual(Array.from(live));
        }
        expect(() => createDistortionKernel(new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])), 'cpp'))
            .toThrow(/cdst_\* exports/);
    });
});
