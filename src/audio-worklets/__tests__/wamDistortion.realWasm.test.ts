/**
 * The "WASM OSC distortion" (#1663) on the real src/wasm/wamFilter.wasm.
 *
 * Integration tier: needs `pnpm run build:wasm:wamfilter` (or build:native).
 *
 *   1. Module contract: the distortion exports are there, and the filter's are unharmed.
 *   2. The shape: soft clip, odd-symmetric, bounded, level-normalised, mix 0 is a bypass,
 *      more drive means more harmonics, hostile input / arguments never poison the stream.
 *   3. Block handling: knob moves are ramped per block, a reset primes the next block at
 *      its target.
 *   4. wam-distortion-processor, run block by block as the audio thread would.
 *   5. The offline kernel (a bounce) is the processor's output bit for bit.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WAM_FILTER_ABI_VERSION, hasWamFilterApi } from '../wamFilter';
import {
    WAM_DISTORTION_PROCESSOR,
    hasWamDistortionApi,
    type WamDistortionExports,
} from '../wamDistortion';
import { createDistortionKernel, distortNoteOffline } from '../../audio/offline/OfflineDistortionStage';

const WASM = join(__dirname, '../../wasm/wamFilter.wasm');
const RATE = 48000;
const BLOCK = 128;

const module = new WebAssembly.Module(new Uint8Array(readFileSync(WASM)));

function instance(): WamDistortionExports {
    const x = new WebAssembly.Instance(module, {}).exports as unknown as WamDistortionExports;
    expect(hasWamDistortionApi(x)).toBe(true);
    return x;
}

function configured(drive: number, mix: number): WamDistortionExports {
    const x = instance();
    expect(x.configureDistortion(drive, mix)).toBe(1);
    return x;
}

function run(x: WamDistortionExports, signal: Float32Array, block = BLOCK): Float32Array {
    const max = x.maxFrames();
    const inp = new Float32Array(x.memory.buffer, x.inPtr(), max);
    const out = new Float32Array(x.memory.buffer, x.outPtr(), max);
    const result = new Float32Array(signal.length);
    for (let at = 0; at < signal.length; at += block) {
        const n = Math.min(block, signal.length - at);
        inp.set(signal.subarray(at, at + n));
        expect(x.processDistortion(n)).toBe(n);
        result.set(out.subarray(0, n), at);
    }
    return result;
}

function sine(freq: number, amp: number, frames: number): Float32Array {
    const s = new Float32Array(frames);
    for (let i = 0; i < frames; i++) s[i] = amp * Math.sin((2 * Math.PI * freq * i) / RATE);
    return s;
}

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

describe('wamFilter.wasm distortion exports', () => {
    it('keeps the filter API and adds the distortion API at the ABI the worklets expect', () => {
        const x = instance();
        expect(hasWamFilterApi(x)).toBe(true);
        expect(x.abiVersion()).toBe(WAM_FILTER_ABI_VERSION);
        expect(WAM_FILTER_ABI_VERSION).toBe(2);
        expect(WebAssembly.Module.imports(module)).toEqual([]);
    });

    it('refuses non-finite arguments and keeps the previous settings', () => {
        const x = configured(1, 1);
        expect(x.configureDistortion(NaN, 0.5)).toBe(0);
        expect(x.configureDistortion(0.5, Infinity)).toBe(0);
        const loud = run(x, sine(220, 0.25, 1024));
        expect(peak(loud)).toBeGreaterThan(0.5); // still driven hard
    });
});

describe('the waveshaper', () => {
    const FRAMES = 4800; // 0.1 s: whole periods of 100 / 200 / 500 Hz

    it('mix 0 is an exact bypass', () => {
        const x = configured(1, 0);
        const input = sine(500, 0.8, FRAMES);
        const out = run(x, input);
        for (let i = 0; i < FRAMES; i++) expect(out[i]).toBeCloseTo(input[i], 6);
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
        const third = (drive: number) => bin(run(configured(drive, 1), sine(100, 0.9, FRAMES)), 300) / bin(run(configured(drive, 1), sine(100, 0.9, FRAMES)), 100);
        expect(third(0.9)).toBeGreaterThan(third(0.3));
        expect(third(0.3)).toBeGreaterThan(third(0.05));
        const dry = run(configured(1, 0), sine(100, 0.9, FRAMES));
        expect(bin(dry, 300)).toBeLessThan(1e-4);
        // Even harmonics stay out: the curve is odd.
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
        expect(Array.from(a)).toEqual(Array.from(b));
        const c = run(configured(-3, -3), sine(100, 0.5, BLOCK));
        const d = run(configured(0, 0), sine(100, 0.5, BLOCK));
        expect(Array.from(c)).toEqual(Array.from(d));
    });

    it('rejects an out-of-range frame count', () => {
        const x = configured(0.5, 1);
        expect(x.processDistortion(-1)).toBe(0);
        expect(x.processDistortion(x.maxFrames() + 1)).toBe(0);
    });
});

describe('block handling', () => {
    it('does not depend on how the stream is chopped when the knobs are steady', () => {
        const input = sine(220, 0.7, 2048);
        const a = run(configured(0.6, 0.8), input, 128);
        const b = run(configured(0.6, 0.8), input, 64);
        expect(Array.from(a)).toEqual(Array.from(b));
    });

    it('ramps a knob move across the block instead of stepping', () => {
        const x = configured(0, 1);
        run(x, new Float32Array(BLOCK).fill(0.05)); // primed at drive 0
        x.configureDistortion(1, 1);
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
        x.configureDistortion(1, 1);
        x.resetDistortion();
        const out = run(x, new Float32Array(BLOCK).fill(0.05));
        const hard = run(configured(1, 1), new Float32Array(BLOCK).fill(0.05))[0];
        expect(out[0]).toBeCloseTo(hard, 5);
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

describe('wam-distortion-processor on the real kernel', () => {
    beforeAll(async () => {
        g.AudioWorkletProcessor = class {
            readonly port = new FakePort();
        };
        g.registerProcessor = (name, ctor) => {
            if (name === WAM_DISTORTION_PROCESSOR) Ctor = ctor;
        };
        g.sampleRate = RATE;
        await import('../wam-distortion-processor');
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

    it('shapes a stream exactly like the bare kernel', () => {
        const input = sine(150, 0.9, 4096);
        const viaProcessor = stream(new Ctor({ processorOptions: { module } }), input, params(0.7, 0.9));
        const viaKernel = run(configured(0.7, 0.9), input);
        expect(Array.from(viaProcessor)).toEqual(Array.from(viaKernel));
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
            kernel: createDistortionKernel(module),
            samples: input,
            params: { distortionDrive: 0.65, distortionMix: 0.75 },
        });
        const whole = Math.floor(input.length / BLOCK) * BLOCK;
        expect(Array.from(offline.subarray(0, whole))).toEqual(Array.from(live.subarray(0, whole)));
    });

    it('refuses a module whose ABI is not the worklets\'', () => {
        // A module with no distortion exports at all (an old build) must be named, not run.
        const oscillators = join(__dirname, '../../wasm/oscillators.wasm');
        // oscillators.wasm has no distortion exports (and needs imports): the kernel is refused with a reason.
        const old = new WebAssembly.Module(new Uint8Array(readFileSync(oscillators)));
        expect(() => createDistortionKernel(old)).toThrow();
    });
});
