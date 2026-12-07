// A Python runtime that "runs" the Pyodide distortion's bake by returning what its f64
// mirror says `generate_distortion_bank()` computes. The Python itself is held to that
// mirror on real NumPy / SciPy by `src/pyodide/__tests__/distortionEngine.test.ts`; this
// stands in for the runtime so the bridge — the call, the copy out, the validation, the
// failure and loading paths — can be tested without CPython.

import { vi } from 'vitest';
import type { PyodideLike } from '../../utils/pyodideBuffers';
import type { PythonRuntimeView } from '../../engines/PyodideFilter';
import {
    GPU_DISTORTION_CURVE_COUNT,
    GPU_DISTORTION_TABLE_SIZE,
    gpuDistortionDriveOf,
} from '../../engines/backends/gpuDistortion';
import { pyodideDistortionCurve } from '../../engines/backends/pyodideDistortion';

let memo: Float32Array | null = null;

/** The bank the Python is meant to return: every curve, curve-major, from the f64 mirror (computed once per file). */
export function pyodideMirrorBank(): Float32Array {
    if (!memo) {
        memo = new Float32Array(GPU_DISTORTION_CURVE_COUNT * GPU_DISTORTION_TABLE_SIZE);
        for (let c = 0; c < GPU_DISTORTION_CURVE_COUNT; c++) {
            memo.set(pyodideDistortionCurve(gpuDistortionDriveOf(c)), c * GPU_DISTORTION_TABLE_SIZE);
        }
    }
    return memo;
}

export interface FakePyodideOptions {
    /** Change what "Python" returned before the bridge sees it. */
    corrupt?: (bank: Float32Array) => void;
    /** Make the Python call raise this. */
    throws?: Error;
    /** Return an empty proxy (what `pyodideSamplesToFloat32` turns into null). */
    empty?: boolean;
}

export function makeFakePyodide(opts: FakePyodideOptions = {}) {
    const calls: unknown[][] = [];
    const proxies: Array<{ toJs: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }> = [];
    const generate = vi.fn((...args: unknown[]) => {
        calls.push(args);
        if (opts.throws) throw opts.throws;
        const bank = opts.empty ? new Float32Array(0) : pyodideMirrorBank().slice();
        if (!opts.empty) opts.corrupt?.(bank);
        const proxy = { toJs: vi.fn(() => bank), destroy: vi.fn() };
        proxies.push(proxy);
        return proxy;
    });
    const pyodide: PyodideLike = {
        globals: { get: (name: string) => (name === 'generate_distortion_bank' ? generate : vi.fn()) },
    };
    return { pyodide, generate, calls, proxies };
}

/** A runtime view the test steers, and the `load` the stage asks it with. */
export function makeFakeRuntime(initial: Partial<PythonRuntimeView> = {}) {
    const view: PythonRuntimeView = { status: 'not-requested', pyodide: null, reason: null, ...initial };
    const load = vi.fn((_requestedBy: string): Promise<PyodideLike | null> => Promise.resolve(view.pyodide));
    return { view, runtime: () => view, load };
}
