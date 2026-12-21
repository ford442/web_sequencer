/**
 * The "Rust distortion" (#1663) on the real public/rust_osc.wasm.
 *
 * Integration tier: needs `pnpm run build:wasm:rust` (and `build:wasm:wamfilter`
 * for the cross-kernel check), or `build:native`.
 *
 *   1. Module contract: the distortion exports are in the module the oscillator and
 *      the filter run from, with no new imports and the same fixed memory.
 *   2. The shape: soft clip, odd-symmetric, bounded, level-normalised, mix 0 is an
 *      exact bypass, more drive means more harmonics, hostile input / arguments
 *      never poison the stream.
 *   3. It is the SAME curve and gain law as the WASM OSC distortion (wamFilter.wasm):
 *      a signal through both kernels agrees to f32 rounding, ramps included, so
 *      switching source does not change the sound.
 *   4. Block handling: knob moves ramp per block, a reset primes the next block at
 *      its target, nothing outside the buffer is written, and the oscillator and
 *      the filter in the same module are undisturbed.
 *   5. SIMD: `rdst_process` is the f32x4 path — it is in the shipped bytes — and it
 *      matches the scalar reference `rdst_process_scalar` (which is genuinely scalar
 *      code) bit for bit for every length, chunking and knob move.
 *   6. rust-distortion-processor, run block by block as the audio thread would.
 *   7. The offline kernel (a bounce) is the processor's output bit for bit.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkRustOscModule } from '../../../tools/check_rust_osc_module.mjs';
import {
    RUST_DISTORTION_ABI_VERSION,
    RUST_DISTORTION_PROCESSOR,
    RUST_DISTORTION_REQUIRED_EXPORTS,
    hasRustDistortionApi,
    type RustDistortionExports,
} from '../rustDistortion';
import { hasRustFilterApi } from '../rustFilter';
import { hasWamDistortionApi, type WamDistortionExports } from '../wamDistortion';
import { createDistortionKernel, distortNoteOffline } from '../../audio/offline/OfflineDistortionStage';

/** `expect.stringContaining` is typed `any`; as a string it can sit inside a typed expected object. */
const stringContaining = (text: string): string => expect.stringContaining(text) as string;

const WASM = join(__dirname, '../../../public/rust_osc.wasm');
const WAM_WASM = join(__dirname, '../../wasm/wamFilter.wasm');
const RATE = 48000;
const BLOCK = 128;

const bytes = new Uint8Array(readFileSync(WASM));
const module = new WebAssembly.Module(bytes);

/** The distortion's surface plus the oscillator / filter halves these tests touch. */
type KernelExports = RustDistortionExports & {
    rosc_init(sampleRate: number): number;
    rosc_out_ptr(): number;
    rosc_freq_ptr(): number;
    rosc_render(shape: number, frames: number, perSampleFreq: number): number;
    rflt_buf_ptr(): number;
    rflt_configure(sampleRate: number, cutoff: number, resonance: number, type: number): number;
    rflt_process(frames: number): number;
};

function instance(): KernelExports {
    const x = new WebAssembly.Instance(module, {}).exports as unknown as KernelExports;
    expect(hasRustDistortionApi(x)).toBe(true);
    return x;
}

function configured(drive: number, mix: number): KernelExports {
    const x = instance();
    expect(x.rdst_configure(drive, mix)).toBe(1);
    return x;
}

const buffer = (x: KernelExports) => new Float32Array(x.memory.buffer, x.rdst_buf_ptr(), x.rosc_max_frames());

type Fn = 'rdst_process' | 'rdst_process_scalar';

/** Stream `signal` through the kernel in `sizes`-sized chunks (repeating). */
function run(x: KernelExports, signal: Float32Array, sizes: number[] = [BLOCK], fn: Fn = 'rdst_process'): Float32Array {
    const buf = buffer(x);
    const result = new Float32Array(signal.length);
    for (let at = 0, b = 0; at < signal.length; b++) {
        const n = Math.min(sizes[b % sizes.length], signal.length - at);
        buf.set(signal.subarray(at, at + n));
        expect(x[fn](n)).toBe(n);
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

const noise = (() => {
    let s = 4711;
    return Float32Array.from({ length: 6000 }, () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x40000000) - 1);
})();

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
const bits = (s: Float32Array) => Array.from(new Uint32Array(s.buffer, s.byteOffset, s.length));

describe('rust_osc.wasm distortion exports', () => {
    it('passes the release gate: the distortion is part of the one rust_osc.wasm surface', () => {
        expect(checkRustOscModule(bytes)).toEqual([]);
        const names = new Set(WebAssembly.Module.exports(module).map((e) => e.name));
        for (const name of RUST_DISTORTION_REQUIRED_EXPORTS) expect(names.has(name), name).toBe(true);
    });

    it('keeps the oscillator and filter API, adds the distortion API at the ABI the worklets expect, and imports nothing', () => {
        const x = instance();
        expect(hasRustFilterApi(x)).toBe(true);
        expect(x.rosc_abi_version()).toBe(RUST_DISTORTION_ABI_VERSION);
        expect(RUST_DISTORTION_ABI_VERSION).toBe(4);
        expect(x.rosc_simd()).toBe(1);
        expect(WebAssembly.Module.imports(module)).toEqual([]);
        expect(x.memory.buffer.byteLength).toBe(2 * 65536); // fixed: it cannot grow
        expect(x.rdst_buf_ptr() + x.rosc_max_frames() * 4).toBeLessThanOrEqual(x.memory.buffer.byteLength);
    });

    it('refuses non-finite arguments and keeps the previous settings', () => {
        const x = configured(1, 1);
        expect(x.rdst_configure(NaN, 0.5)).toBe(0);
        expect(x.rdst_configure(0.5, Infinity)).toBe(0);
        expect(x.rdst_configure(-Infinity, 0.5)).toBe(0);
        const loud = run(x, sine(220, 0.25, 1024));
        expect(peak(loud)).toBeGreaterThan(0.5); // still driven hard
    });

    it('an unconfigured distortion passes audio through unchanged', () => {
        const x = instance();
        const input = sine(220, 0.5, 512);
        expect(bits(run(x, input))).toEqual(bits(input));
    });
});

describe('the waveshaper', () => {
    const FRAMES = 4800; // 0.1 s: whole periods of 100 / 200 / 500 Hz

    it('mix 0 is an exact bypass, bit for bit', () => {
        const x = configured(1, 0);
        const input = sine(500, 0.8, FRAMES);
        expect(bits(run(x, input))).toEqual(bits(input));
    });

    it('mix 1 is exactly the shaped signal, even for an input far past full scale', () => {
        const x = configured(1, 1);
        const out = run(x, Float32Array.of(1e9, -1e9, 3e38, 0.5));
        expect(Array.from(out.subarray(0, 3))).toEqual([1, -1, 1]);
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

    it('adds odd harmonics as drive rises, and none to a pure sine at zero mix; even harmonics stay out', () => {
        const third = (drive: number) => {
            const out = run(configured(drive, 1), sine(100, 0.9, FRAMES));
            return bin(out, 300) / bin(out, 100);
        };
        expect(third(0.9)).toBeGreaterThan(third(0.3));
        expect(third(0.3)).toBeGreaterThan(third(0.05));
        expect(bin(run(configured(1, 0), sine(100, 0.9, FRAMES)), 300)).toBeLessThan(1e-4);
        const driven = run(configured(0.9, 1), sine(100, 0.9, FRAMES));
        expect(bin(driven, 200)).toBeLessThan(1e-3 * bin(driven, 100));
    });

    it('is monotonic', () => {
        const x = configured(0.7, 1);
        const ramp = new Float32Array(BLOCK);
        for (let i = 0; i < BLOCK; i++) ramp[i] = -1 + (2 * i) / (BLOCK - 1);
        const out = run(x, ramp);
        for (let i = 1; i < BLOCK; i++) expect(out[i]).toBeGreaterThanOrEqual(out[i - 1]);
    });

    it('turns a stray NaN / Infinity into silence instead of poisoning the stream', () => {
        const x = configured(0.8, 1);
        const input = new Float32Array(BLOCK).fill(0.5);
        input[10] = NaN;
        input[20] = Infinity;
        input[30] = -Infinity;
        const out = run(x, input);
        for (const v of out) expect(Number.isFinite(v)).toBe(true);
        expect(out[10]).toBe(0);
        expect(out[20]).toBe(0);
        expect(out[30]).toBe(0);
        expect(out[40]).toBeGreaterThan(0.5);
    });

    it('clamps drive / mix to 0-1', () => {
        const a = run(configured(5, 7), sine(100, 0.5, BLOCK));
        const b = run(configured(1, 1), sine(100, 0.5, BLOCK));
        expect(bits(a)).toEqual(bits(b));
        const c = run(configured(-3, -3), sine(100, 0.5, BLOCK));
        const d = run(configured(0, 0), sine(100, 0.5, BLOCK));
        expect(bits(c)).toEqual(bits(d));
    });

    it('clamps a block longer than its buffer instead of writing past it', () => {
        const x = configured(0.5, 1);
        expect(x.rdst_process(x.rosc_max_frames() + 1)).toBe(x.rosc_max_frames());
        expect(x.rdst_process(0)).toBe(0);
    });
});

/* ---- the same curve and gain law as the WASM OSC distortion ---- */

describe('against the WASM OSC distortion (wamFilter.wasm)', () => {
    const wam = new WebAssembly.Module(new Uint8Array(readFileSync(WAM_WASM)));

    function wamInstance(drive: number, mix: number): WamDistortionExports {
        const x = new WebAssembly.Instance(wam, {}).exports as unknown as WamDistortionExports;
        expect(hasWamDistortionApi(x)).toBe(true);
        expect(x.configureDistortion(drive, mix)).toBe(1);
        return x;
    }

    function wamRun(x: WamDistortionExports, signal: Float32Array): Float32Array {
        const inp = new Float32Array(x.memory.buffer, x.inPtr(), x.maxFrames());
        const out = new Float32Array(x.memory.buffer, x.outPtr(), x.maxFrames());
        const result = new Float32Array(signal.length);
        for (let at = 0; at < signal.length; at += BLOCK) {
            const n = Math.min(BLOCK, signal.length - at);
            inp.set(signal.subarray(at, at + n));
            expect(x.processDistortion(n)).toBe(n);
            result.set(out.subarray(0, n), at);
        }
        return result;
    }

    const worst = (a: Float32Array, b: Float32Array) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);

    it('agrees to f32 rounding across the drive and mix range, so changing source does not change the sound', () => {
        const input = Float32Array.from(noise.subarray(0, 4096), (v) => v * 1.4); // past full scale too
        for (const drive of [0, 0.1, 0.4, 0.75, 1]) {
            for (const mix of [0, 0.5, 1]) {
                const rust = run(configured(drive, mix), input);
                const as = wamRun(wamInstance(drive, mix), input);
                expect(worst(rust, as), `drive ${drive} mix ${mix}`).toBeLessThan(2e-6);
            }
        }
    });

    it('ramps a knob move the same way', () => {
        const input = new Float32Array(2 * BLOCK).fill(0.05);
        const r = configured(0, 1);
        const a = wamInstance(0, 1);
        const first = run(r, input.subarray(0, BLOCK));
        const firstAs = wamRun(a, input.subarray(0, BLOCK));
        r.rdst_configure(1, 0.5);
        a.configureDistortion(1, 0.5);
        const second = run(r, input.subarray(BLOCK));
        const secondAs = wamRun(a, input.subarray(BLOCK));
        expect(worst(first, firstAs)).toBeLessThan(2e-6);
        expect(worst(second, secondAs)).toBeLessThan(2e-6);
        expect(second[BLOCK - 1]).toBeGreaterThan(second[0]); // and it really did move
    });
});

/* ---- block handling ---- */

describe('block handling', () => {
    it('does not depend on how the stream is chopped when the knobs are steady', () => {
        const input = sine(220, 0.7, 2048);
        const a = run(configured(0.6, 0.8), input, [128]);
        const b = run(configured(0.6, 0.8), input, [64]);
        expect(bits(a)).toEqual(bits(b));
    });

    it('ramps a knob move across the block instead of stepping', () => {
        const x = configured(0, 1);
        run(x, new Float32Array(BLOCK).fill(0.05)); // primed at drive 0
        x.rdst_configure(1, 1);
        const out = run(x, new Float32Array(BLOCK).fill(0.05));
        const flat = run(configured(0, 1), new Float32Array(BLOCK).fill(0.05))[0];
        const hard = run(configured(1, 1), new Float32Array(BLOCK).fill(0.05))[0];
        expect(out[0]).toBeCloseTo(flat, 5);
        expect(out[BLOCK - 1]).toBeGreaterThan(out[0]);
        expect(out[BLOCK - 1]).toBeLessThan(hard);
        // The next block is at the target.
        const after = run(x, new Float32Array(BLOCK).fill(0.05));
        expect(after[0]).toBeCloseTo(hard, 5);
    });

    it('a reset primes the next block at its target (a new note does not glide in from the last)', () => {
        const x = configured(0, 1);
        run(x, new Float32Array(BLOCK).fill(0.05));
        x.rdst_configure(1, 1);
        x.rdst_reset();
        const out = run(x, new Float32Array(BLOCK).fill(0.05));
        const hard = run(configured(1, 1), new Float32Array(BLOCK).fill(0.05))[0];
        expect(out[0]).toBeCloseTo(hard, 5);
    });

    it('writes only the distortion buffer and the knob state next to it: not the oscillator / filter buffers, not the rest of memory', () => {
        const x = configured(0.8, 0.7);
        const mem = new Uint8Array(x.memory.buffer);
        const lo = x.rdst_buf_ptr();
        const hi = lo + x.rosc_max_frames() * 4;
        // `Engine` is repr(C) with the `Distortion` state (four f32 knobs and a flag,
        // 20 bytes with padding) immediately before the in-place buffer.
        const stateFrom = lo - 20;
        const snapshot = mem.slice();
        x.rdst_reset();
        run(x, noise);
        for (let i = 0; i < mem.length; i++) {
            if ((i < stateFrom || i >= hi) && mem[i] !== snapshot[i]) {
                throw new Error(`byte ${i} written outside the distortion state and buffer [${stateFrom}, ${hi})`);
            }
        }
    });

    it('the oscillator and the filter in the same module are undisturbed by it, and it by them', () => {
        const x = configured(1, 1);
        expect(x.rosc_init(RATE)).toBe(1);
        new Float32Array(x.memory.buffer, x.rosc_freq_ptr(), 1)[0] = 440;
        x.rosc_render(0, BLOCK, 0);
        const osc = new Float32Array(x.memory.buffer, x.rosc_out_ptr(), BLOCK).slice();
        expect(x.rflt_configure(RATE, 800, 2, 0)).toBe(1);
        const filt = new Float32Array(x.memory.buffer, x.rflt_buf_ptr(), BLOCK);
        filt.fill(0.25);

        const alone = run(configured(1, 1), osc);
        const beside = run(x, osc);
        expect(bits(beside)).toEqual(bits(alone));
        expect(Array.from(new Float32Array(x.memory.buffer, x.rosc_out_ptr(), BLOCK))).toEqual(Array.from(osc));
        expect(filt.every((v) => v === 0.25)).toBe(true);
        expect(x.rflt_process(BLOCK)).toBe(BLOCK); // the filter still works
    });
});

/* ---- SIMD: the f32x4 path is what runs, and it is exact ---- */

/** Each function body of the code section, by function index (the module imports none). */
function functionBodies(wasm: Uint8Array): Uint8Array[] {
    let p = 8;
    const uleb = () => {
        let r = 0;
        let shift = 0;
        let b: number;
        do {
            b = wasm[p++];
            r |= (b & 0x7f) << shift;
            shift += 7;
        } while (b & 0x80);
        return r >>> 0;
    };
    while (p < wasm.length) {
        const id = wasm[p++];
        const len = uleb();
        const end = p + len;
        if (id === 10) {
            const bodies: Uint8Array[] = [];
            for (let n = uleb(); n > 0; n--) {
                const size = uleb();
                bodies.push(wasm.subarray(p, p + size));
                p += size;
            }
            return bodies;
        }
        p = end;
    }
    return [];
}

function exportedFunctionIndex(wasm: Uint8Array, name: string): number {
    let p = 8;
    const uleb = () => {
        let r = 0;
        let shift = 0;
        let b: number;
        do {
            b = wasm[p++];
            r |= (b & 0x7f) << shift;
            shift += 7;
        } while (b & 0x80);
        return r >>> 0;
    };
    while (p < wasm.length) {
        const id = wasm[p++];
        const len = uleb();
        const end = p + len;
        if (id === 7) {
            for (let n = uleb(); n > 0; n--) {
                const nameLen = uleb();
                const got = new TextDecoder().decode(wasm.subarray(p, p + nameLen));
                p += nameLen;
                const kind = wasm[p++];
                const index = uleb();
                if (kind === 0 && got === name) return index;
            }
        }
        p = end;
    }
    throw new Error(`no exported function ${name}`);
}

function countOp(body: Uint8Array, op: number[]): number {
    let n = 0;
    for (let i = 0; i + op.length <= body.length; i++) {
        if (op.every((v, k) => body[i + k] === v)) n++;
    }
    return n;
}

// SIMD opcodes are 0xfd + a LEB128 sub-opcode.
const F32X4 = {
    add: [0xfd, 0xe4, 0x01],
    mul: [0xfd, 0xe6, 0x01],
    div: [0xfd, 0xe7, 0x01],
    pmin: [0xfd, 0xea, 0x01],
    pmax: [0xfd, 0xeb, 0x01],
};

describe('SIMD distortion path', () => {
    it('rdst_process is f32x4 arithmetic in the shipped bytes; the reference is scalar code', () => {
        const bodies = functionBodies(bytes);
        const simd = bodies[exportedFunctionIndex(bytes, 'rdst_process')];
        const scalar = bodies[exportedFunctionIndex(bytes, 'rdst_process_scalar')];
        // One group of four: two clip_shape (2 pmax, 2 pmin, 2 divides each side of the
        // curve's quotient, 3 multiplies) plus the ramps, the gain, the quotient and the blend.
        expect(countOp(simd, F32X4.mul)).toBeGreaterThanOrEqual(12);
        expect(countOp(simd, F32X4.add)).toBeGreaterThanOrEqual(9);
        expect(countOp(simd, F32X4.div)).toBeGreaterThanOrEqual(3);
        expect(countOp(simd, F32X4.pmin)).toBeGreaterThanOrEqual(2);
        expect(countOp(simd, F32X4.pmax)).toBeGreaterThanOrEqual(2);
        // The reference really is one lane at a time (the optimizer must not have widened
        // it), so the parity below compares two independent paths.
        for (const [name, op] of Object.entries(F32X4)) expect(countOp(scalar, op), name).toBe(0);
    });

    it('matches the scalar reference bit for bit, for every length, chunking and knob move', () => {
        const lengths = [0, 1, 2, 3, 4, 5, 7, 8, 13, 31, 64, 127, 128, 129, 1021, 1024];
        for (const len of lengths) {
            const a = configured(0.3, 1);
            const b = configured(0.3, 1);
            for (let step = 0; step < 6; step++) {
                // Move the knobs every block so the ramps are live.
                const drive = (step * 0.37) % 1;
                const mix = 1 - ((step * 0.21) % 1);
                expect(a.rdst_configure(drive, mix)).toBe(1);
                expect(b.rdst_configure(drive, mix)).toBe(1);
                const chunk = Float32Array.from(noise.subarray(step * 997, step * 997 + len), (v) => v * 1.3);
                const ba = buffer(a);
                const bb = buffer(b);
                ba.set(chunk);
                bb.set(chunk);
                expect(a.rdst_process(len)).toBe(b.rdst_process_scalar(len));
                expect(bits(ba.slice(0, len)), `len ${len} step ${step}`).toEqual(bits(bb.slice(0, len)));
            }
        }
    });

    it('matches the scalar reference over a long stream in odd-sized chunks, with hostile samples in it', () => {
        const hostile = noise.slice();
        hostile[17] = NaN;
        hostile[900] = Infinity;
        hostile[2001] = -Infinity;
        hostile[3000] = 3e38;
        const sizes = [128, 1, 3, 127, 64, 5];
        const fast = run(configured(0.85, 0.9), hostile, sizes, 'rdst_process');
        const ref = run(configured(0.85, 0.9), hostile, sizes, 'rdst_process_scalar');
        expect(bits(fast)).toEqual(bits(ref));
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
type ProcessorCtor = (new (options: { processorOptions: { module: unknown } }) => Processor) & {
    parameterDescriptors: Array<{ name: string; defaultValue: number; minValue: number; maxValue: number; automationRate: string }>;
};
const g = globalThis as unknown as {
    sampleRate?: number;
    AudioWorkletProcessor?: unknown;
    registerProcessor?: (name: string, ctor: ProcessorCtor) => void;
};
let Ctor: ProcessorCtor;

describe('rust-distortion-processor on the real kernel', () => {
    beforeAll(async () => {
        g.AudioWorkletProcessor = class {
            readonly port = new FakePort();
        };
        g.registerProcessor = (name, ctor) => {
            if (name === RUST_DISTORTION_PROCESSOR) Ctor = ctor;
        };
        g.sampleRate = RATE;
        await import('../rust-distortion-processor');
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

    it('registers the same two k-rate AudioParams as the WASM OSC distortion node', () => {
        expect(Ctor.parameterDescriptors).toEqual([
            { name: 'drive', defaultValue: 0.4, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
            { name: 'mix', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
        ]);
    });

    it('instantiates synchronously from processorOptions and reports ready, with its path', () => {
        const node = new Ctor({ processorOptions: { module } });
        expect(node.port.posted).toEqual([{ type: 'ready', simd: true, maxFrames: 1024 }]);
    });

    it('reports an error, and stays silent, when it is not given a module', () => {
        const node = new Ctor({ processorOptions: { module: undefined } });
        expect(node.port.posted[0]).toMatchObject({ type: 'error' });
        const out = new Float32Array(BLOCK);
        expect(node.process([[new Float32Array(BLOCK).fill(1)]], [[out]], params(1, 1))).toBe(true);
        expect(peak(out)).toBe(0);
    });

    it('refuses a module that is not rust_osc.wasm (no rdst_* exports), silent, with the reason', () => {
        const wam = new WebAssembly.Module(new Uint8Array(readFileSync(WAM_WASM)));
        const node = new Ctor({ processorOptions: { module: wam } });
        expect(node.port.posted[0]).toMatchObject({ type: 'error', reason: stringContaining('rdst_*') });
        const out = new Float32Array(BLOCK);
        node.process([[new Float32Array(BLOCK).fill(1)]], [[out]], params(1, 1));
        expect(peak(out)).toBe(0);
    });

    it('shapes a stream exactly like the bare kernel', () => {
        const input = sine(150, 0.9, 4096);
        const viaProcessor = stream(new Ctor({ processorOptions: { module } }), input, params(0.7, 0.9));
        const viaKernel = run(configured(0.7, 0.9), input);
        expect(bits(viaProcessor)).toEqual(bits(viaKernel));
        expect(peak(viaProcessor)).toBeGreaterThan(0.5);
    });

    it('is silent rather than passing raw audio when its knobs are refused', () => {
        const node = new Ctor({ processorOptions: { module } });
        const out = new Float32Array(BLOCK);
        node.process([[new Float32Array(BLOCK).fill(0.5)]], [[out]], params(NaN, 1));
        expect(peak(out)).toBe(0);
    });

    it('keeps its last settings when a later automation value is refused', () => {
        const node = new Ctor({ processorOptions: { module } });
        const note = new Float32Array(BLOCK).fill(0.3);
        const good = new Float32Array(BLOCK);
        node.process([[note]], [[good]], params(0.9, 1));
        const after = new Float32Array(BLOCK);
        node.process([[note]], [[after]], params(NaN, 1));
        expect(bits(after)).toEqual(bits(good));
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
        const hard = run(configured(1, 1), note)[0];
        expect(first[0]).toBeCloseTo(hard, 5);
    });

    it('stops (returns false) once disposed', () => {
        const node = new Ctor({ processorOptions: { module } });
        node.port.onmessage?.({ data: { type: 'dispose' } });
        expect(node.process([[new Float32Array(BLOCK)]], [[new Float32Array(BLOCK)]], params(0.5, 1))).toBe(false);
    });
});

describe('the offline kernel (a bounce)', () => {
    it('is the live processor\'s output bit for bit', () => {
        const input = sine(173, 0.85, 5000); // not a multiple of the quantum: a short last block too
        const live = new Float32Array(input.length);
        const node = new Ctor({ processorOptions: { module } });
        const p = { drive: new Float32Array([0.65]), mix: new Float32Array([0.75]) };
        for (let at = 0; at < input.length; at += BLOCK) {
            const n = Math.min(BLOCK, input.length - at);
            const out = new Float32Array(BLOCK);
            const inBlock = new Float32Array(BLOCK);
            inBlock.set(input.subarray(at, at + n));
            node.process([[inBlock]], [[out]], p);
            live.set(out.subarray(0, n), at);
        }
        // The live quantum is always 128 frames; compare on the whole quanta.
        const offline = distortNoteOffline({
            kernel: createDistortionKernel(module, 'rust'),
            samples: input,
            params: { distortionDrive: 0.65, distortionMix: 0.75 },
        });
        const whole = Math.floor(input.length / BLOCK) * BLOCK;
        expect(bits(offline.slice(0, whole))).toEqual(bits(live.slice(0, whole)));
    });

    it('refuses a module that is not rust_osc.wasm, naming the missing exports', () => {
        const wam = new WebAssembly.Module(new Uint8Array(readFileSync(WAM_WASM)));
        expect(() => createDistortionKernel(wam, 'rust')).toThrow(/rdst_\*/);
        // …and the AssemblyScript kernel is refused for the WASM OSC source just the same the other way round.
        expect(() => createDistortionKernel(module, 'wam')).toThrow(/distortion exports/);
    });
});
