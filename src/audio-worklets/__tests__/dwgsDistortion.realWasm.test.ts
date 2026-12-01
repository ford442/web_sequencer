/**
 * The "DWGS distortion" (#1663) on the real public/dwgs_osc.wasm.
 *
 * Integration tier: needs `pnpm run build:wasm:dwgs` (or `build:native`); a
 * missing binary fails the tier closed.
 *
 *   1. Module contract: the distortion exports are in the module the dwgs-*
 *      oscillator and the DWGS filter run from, with no imports, fixed memory and
 *      a buffer of its own.
 *   2. The curve: the biased diode pair the kernel documents (checked against a
 *      JS model of the same formula), zero in is zero out, a full-scale swing
 *      leaves as one.
 *   3. It is a DISTINCT sound from the WASM OSC / Rust soft clip: asymmetric, so
 *      it makes even harmonics the symmetric Padé curve cannot; DC-blocked.
 *   4. It shapes ANY oscillator: the DWGS kernel's own wave and a plain sine;
 *      oscillator, filter and distortion in one instance stay apart.
 *   5. Block handling: chopping-independent, knobs ramp, bad arguments are
 *      refused, MIX 0 is the input bit for bit, a silent tail decays to zero.
 *   6. dwgs-distortion-processor, run block by block as the audio thread would,
 *      and the offline bounce: both equal the kernel run alone, bit for bit.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkDwgsOscModule } from '../../../tools/check_dwgs_osc_module.mjs';
import { DWGS_OSC_WAVE_COUNT, instantiateDwgsOsc, type DwgsOscExports } from '../dwgsOsc';
import { instantiateDwgsFilter, type DwgsFilterExports } from '../dwgsFilter';
import {
    DWGS_DISTORTION_ABI_VERSION,
    DWGS_DISTORTION_PROCESSOR,
    DWGS_DISTORTION_REQUIRED_EXPORTS,
    instantiateDwgsDistortion,
    type DwgsDistortionExports,
} from '../dwgsDistortion';
import { createDistortionKernel, distortNoteOffline } from '../../audio/offline/OfflineDistortionStage';

const WASM = join(__dirname, '../../../public/dwgs_osc.wasm');
const RATE = 48000;
const BLOCK = 128;

const bytes = new Uint8Array(readFileSync(WASM));
const module = new WebAssembly.Module(bytes);

const instance = (): DwgsDistortionExports => instantiateDwgsDistortion(module);

const buffer = (x: DwgsDistortionExports): Float32Array =>
    new Float32Array(x.memory.buffer, x.ddst_buf_ptr(), x.dwgs_max_frames());

function configured(drive: number, mix: number, rate = RATE): DwgsDistortionExports {
    const x = instance();
    expect(x.ddst_configure(rate, drive, mix)).toBe(1);
    return x;
}

/** Stream `signal` through the kernel in `sizes`-sized chunks (repeating). */
function run(x: DwgsDistortionExports, signal: Float32Array, sizes: number[] = [BLOCK]): Float32Array {
    const buf = buffer(x);
    const result = new Float32Array(signal.length);
    for (let at = 0, b = 0; at < signal.length; b++) {
        const n = Math.min(sizes[b % sizes.length], signal.length - at);
        buf.set(signal.subarray(at, at + n));
        expect(x.ddst_process(n)).toBe(n);
        result.set(buf.subarray(0, n), at);
        at += n;
    }
    return result;
}

const sine = (f: number, frames: number, amp = 1): Float32Array =>
    Float32Array.from({ length: frames }, (_, i) => amp * Math.sin((2 * Math.PI * f * i) / RATE));

/** Power of the `k`-th bin of a one-second signal (Goertzel). */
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

/** The documented curve (dwgs-audio/src/lib.rs `diode_shape`), in f64. */
function diodeShape(x: number, drive: number): number {
    const diode = (v: number) => v / Math.sqrt(1 + v * v);
    const g = 1 + drive * 19;
    const b = 0.25 * Math.sqrt(g);
    return (diode(g * x + b) - diode(b)) / ((diode(g + b) - diode(b - g)) / 2);
}

/** The WASM OSC / Rust soft clip (Padé tanh, normalised): the curve this one is not. */
function padeShape(x: number, drive: number): number {
    const clip = (v: number) => {
        const c = Math.max(-3, Math.min(3, v));
        return (c * (27 + c * c)) / (27 + 9 * c * c);
    };
    const g = 1 + drive * 23;
    return clip(g * x) / clip(g);
}

describe('module contract', () => {
    it('passes the release gate: the distortion is part of the one dwgs_osc.wasm surface', () => {
        expect(checkDwgsOscModule(bytes)).toEqual([]);
    });

    it('imports nothing and exports the distortion surface the worklet requires', () => {
        expect(WebAssembly.Module.imports(module)).toEqual([]);
        const names = new Set(WebAssembly.Module.exports(module).map((e) => e.name));
        for (const name of DWGS_DISTORTION_REQUIRED_EXPORTS) expect(names.has(name), name).toBe(true);
    });

    it('is ABI-compatible with the processor and keeps fixed, non-shared memory', () => {
        const x = instance();
        expect(x.dwgs_abi_version()).toBe(DWGS_DISTORTION_ABI_VERSION);
        expect(x.memory.buffer).toBeInstanceOf(ArrayBuffer);
        expect(() => x.memory.grow(1)).toThrow();
    });

    it('keeps its buffer inside memory and apart from the oscillator and filter buffers', () => {
        const x = instance() as DwgsDistortionExports & DwgsOscExports & DwgsFilterExports;
        const n = x.dwgs_max_frames() * 4;
        const d = x.ddst_buf_ptr();
        expect(d + n).toBeLessThanOrEqual(x.memory.buffer.byteLength);
        for (const other of [x.dwgs_freq_ptr(), x.dwgs_out_ptr(), x.dflt_buf_ptr()]) {
            expect(d + n <= other || other + n <= d, `overlaps ${other}`).toBe(true);
        }
    });
});

describe('the curve: a biased diode pair', () => {
    it.each([0, 0.3, 0.7, 1])('drive %d: the first sample of a block is the documented shape (blocker at rest)', (drive) => {
        for (const v of [-1, -0.5, -0.1, 0, 0.05, 0.3, 0.8, 1]) {
            const x = configured(drive, 1);
            const out = run(x, new Float32Array([v]));
            expect(out[0], `x=${v}`).toBeCloseTo(diodeShape(Math.fround(v), Math.fround(drive)), 5);
        }
    });

    it('zero in is zero out; a full-scale swing leaves as one; the negative half reaches further', () => {
        for (const drive of [0, 0.5, 1]) {
            expect(diodeShape(0, drive)).toBe(0);
            expect(diodeShape(1, drive) - diodeShape(-1, drive)).toBeCloseTo(2, 12);
            expect(-diodeShape(-1, drive)).toBeGreaterThan(diodeShape(1, drive));
        }
        expect(Array.from(run(configured(0.8, 1), new Float32Array(256)))).toEqual(new Array(256).fill(0));
    });
});

describe('a distinct sound: even harmonics, DC-blocked', () => {
    const settle = 8000;
    const shaped = (drive: number) => run(configured(drive, 1), sine(375, settle + RATE, 0.8)).subarray(settle);

    it.each([0.2, 0.6, 1])('drive %d: a 2nd harmonic within ~25 dB of the fundamental', (drive) => {
        const y = shaped(drive);
        const ratio = binPower(y, 750) / binPower(y, 375);
        expect(10 * Math.log10(ratio)).toBeGreaterThan(-26);
    });

    it('the WASM OSC / Rust curve makes no 2nd harmonic at all from the same sine', () => {
        const x = sine(375, RATE, 0.8);
        const y = Float32Array.from(x, (v) => padeShape(v, 0.6));
        expect(binPower(y, 750) / binPower(y, 375)).toBeLessThan(1e-12);
    });

    it('more drive is more harmonics', () => {
        const thd = (drive: number) => {
            const y = shaped(drive);
            let h = 0;
            for (let k = 2; k <= 8; k++) h += binPower(y, 375 * k);
            return h / binPower(y, 375);
        };
        const [lo, mid, hi] = [thd(0), thd(0.5), thd(1)];
        expect(lo).toBeLessThan(mid);
        expect(mid).toBeLessThan(hi);
    });

    it('the blocker takes out the offset the asymmetry leaves', () => {
        const y = shaped(1);
        const mean = y.reduce((s, v) => s + v, 0) / y.length;
        expect(Math.abs(mean)).toBeLessThan(1e-3);
        const raw = Float32Array.from(sine(375, RATE, 0.8), (v) => diodeShape(v, 1));
        expect(Math.abs(raw.reduce((s, v) => s + v, 0) / raw.length)).toBeGreaterThan(0.05);
        expect(y.every((v) => Number.isFinite(v) && Math.abs(v) < 1.5)).toBe(true);
    });
});

describe('shapes any oscillator', () => {
    it('the DWGS kernel\'s own waves, rendered in the SAME instance, without disturbing them', () => {
        const x = instance() as DwgsDistortionExports & DwgsOscExports;
        expect(x.dwgs_init(RATE)).toBe(1);
        expect(x.ddst_configure(RATE, 0.7, 1)).toBe(1);
        const max = x.dwgs_max_frames();
        const freq = new Float32Array(x.memory.buffer, x.dwgs_freq_ptr(), max);
        const out = new Float32Array(x.memory.buffer, x.dwgs_out_ptr(), max);
        const dbuf = buffer(x);
        for (let wave = 0; wave < DWGS_OSC_WAVE_COUNT; wave++) {
            const solo = instantiateDwgsOsc(module, RATE);
            const soloOut = new Float32Array(solo.memory.buffer, solo.dwgs_out_ptr(), max);
            new Float32Array(solo.memory.buffer, solo.dwgs_freq_ptr(), max)[0] = 110;
            solo.dwgs_reset(0);
            solo.dwgs_render(wave, BLOCK, 0);

            freq[0] = 110;
            x.dwgs_reset(0);
            x.dwgs_render(wave, BLOCK, 0);
            const rendered = out.slice(0, BLOCK);
            expect(Array.from(rendered), `wave ${wave}`).toEqual(Array.from(soloOut.subarray(0, BLOCK)));
            dbuf.set(rendered);
            x.ddst_reset();
            x.ddst_process(BLOCK);
            const want = run(configured(0.7, 1), rendered);
            expect(Array.from(dbuf.subarray(0, BLOCK)), `wave ${wave}`).toEqual(Array.from(want));
            // The oscillator's output was not touched by the distortion.
            expect(Array.from(out.subarray(0, BLOCK))).toEqual(Array.from(rendered));
        }
    });

    it('a DWGS-filtered signal, filter and distortion each in their own instance', () => {
        const f = instantiateDwgsFilter(module);
        expect(f.dflt_configure(RATE, 1200, 2, 0)).toBe(1);
        const fb = new Float32Array(f.memory.buffer, f.dflt_buf_ptr(), f.dwgs_max_frames());
        const input = sine(220, 4096, 0.9);
        const filtered = new Float32Array(input.length);
        for (let at = 0; at < input.length; at += BLOCK) {
            fb.set(input.subarray(at, at + BLOCK));
            f.dflt_process(BLOCK);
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

    it('a knob move ramps across the next block instead of jumping', () => {
        // MIX 0 -> 1 at full drive: the block after the move starts exactly dry and
        // ends a 128th short of fully wet (the blocker runs on the wet path either way).
        const x = configured(1, 0);
        const ref = configured(1, 1);
        const both = sine(440, 2 * BLOCK, 0.8);
        run(x, both.subarray(0, BLOCK));
        const wet = run(ref, both);
        expect(x.ddst_configure(RATE, 1, 1)).toBe(1);
        const ramped = run(x, both.subarray(BLOCK));
        expect(ramped[0]).toBe(both[BLOCK]);
        for (let i = 0; i < BLOCK; i++) {
            const m = i / BLOCK;
            expect(ramped[i]).toBeCloseTo((1 - m) * both[BLOCK + i] + m * wet[BLOCK + i], 5);
        }
    });

    it('refuses unusable configuration and keeps shaping with the previous knobs', () => {
        const x = configured(0.4, 1);
        expect(x.ddst_configure(RATE, Number.NaN, 1)).toBe(0);
        expect(x.ddst_configure(RATE, 0.4, Number.POSITIVE_INFINITY)).toBe(0);
        expect(x.ddst_configure(1000, 0.4, 1)).toBe(0);
        expect(x.ddst_configure(Number.NaN, 0.4, 1)).toBe(0);
        expect(Array.from(run(x, input))).toEqual(Array.from(run(configured(0.4, 1), input)));
    });

    it('clamps a block longer than its buffer; an unconfigured stage is an identity; non-finite input is silenced', () => {
        const x = instance();
        expect(x.ddst_process(5000)).toBe(x.dwgs_max_frames());
        expect(Array.from(run(x, input.subarray(0, 256)))).toEqual(Array.from(input.subarray(0, 256)));
        const y = configured(0.5, 1);
        const out = run(y, new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.5]));
        expect(Array.from(out).every(Number.isFinite)).toBe(true);
    });

    it('a silent tail decays to exactly zero, and ddst_reset() starts from rest', () => {
        const x = configured(1, 1);
        run(x, sine(100, 2048, 0.9));
        const tail = run(x, new Float32Array(RATE * 4));
        expect(tail[tail.length - 1]).toBe(0);
        run(x, sine(100, 300, 0.9));
        x.ddst_reset();
        expect(Array.from(run(x, input))).toEqual(Array.from(run(configured(1, 1), input)));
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

describe('dwgs-distortion-processor on the real kernel', () => {
    beforeAll(async () => {
        g.AudioWorkletProcessor = class {
            readonly port = new FakePort();
        };
        g.registerProcessor = (name, ctor) => {
            if (name === DWGS_DISTORTION_PROCESSOR) Ctor = ctor;
        };
        g.sampleRate = RATE;
        await import('../dwgs-distortion-processor');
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

    it('refuses a module that is not dwgs_osc.wasm (no ddst_* exports), silent, with the reason', () => {
        const other = new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
        const node = new Ctor({ processorOptions: { module: other } });
        expect(node.port.posted[0]?.type).toBe('error');
        expect(String(node.port.posted[0]?.reason)).toContain('ddst_');
        expect(stream(node, sine(440, 512), params(0.5, 1)).every((v) => v === 0)).toBe(true);
    });

    it('the worklet output is the kernel run alone, bit for bit', () => {
        const node = new Ctor({ processorOptions: { module } });
        const input = sine(523, 4096, 0.8);
        expect(Array.from(stream(node, input, params(0.65, 0.9))))
            .toEqual(Array.from(run(configured(0.65, 0.9), input)));
    });

    it('outputs silence with no source connected, and starts from rest when one arrives', () => {
        const node = new Ctor({ processorOptions: { module } });
        const p = params(0.9, 1);
        stream(node, sine(900, 1024), p);
        const out = new Float32Array(BLOCK);
        node.process([[]], [[out]], p);
        expect(out.every((v) => v === 0)).toBe(true);
        expect(Array.from(stream(node, sine(900, 1024), p)))
            .toEqual(Array.from(run(configured(0.9, 1), sine(900, 1024))));
    });

    it('stops (returns false) once disposed', () => {
        const node = new Ctor({ processorOptions: { module } });
        node.port.onmessage?.({ data: { type: 'dispose' } });
        expect(node.process([[new Float32Array(BLOCK)]], [[new Float32Array(BLOCK)]], params(0.5, 1))).toBe(false);
    });

    it('the offline bounce equals the live node, bit for bit', () => {
        const node = new Ctor({ processorOptions: { module } });
        const input = sine(196, 5120, 0.85);
        const live = stream(node, input, params(0.7, 0.8));
        const offline = distortNoteOffline({
            kernel: createDistortionKernel(module, 'dwgs', RATE),
            samples: input,
            params: { distortionDrive: 0.7, distortionMix: 0.8 },
        });
        expect(Array.from(offline)).toEqual(Array.from(live));
        expect(() => createDistortionKernel(new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])), 'dwgs'))
            .toThrow(/ddst_\* exports/);
    });
});
