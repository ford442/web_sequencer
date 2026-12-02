// The Pyodide distortion (#1663): a post-filter waveshaper whose transfer curves are
// rendered by SciPy.
//
// The same kind of *table* source as the WebGPU distortion (`WebGpuDistortion`): Python
// cannot be a worklet stage (CPython runs on the main thread), but a waveshaper is
// *defined* by its table, and rendering tables ahead of time is what the Python runtime
// is for. So:
//
//   bake     sync, once. `generate_distortion_bank()` (hyphon_engine.py, `scipy.special.erf`)
//            returns a transfer curve for every step of the DRIVE knob — 101 curves of
//            4097 samples, ~1.6 MB, the WebGPU bank's shape — which is copied into JS
//            memory. After that Python is not involved: a note never waits for it.
//   play     sync. A voice's node is the shared `TableDistortionNode`: a native
//            `WaveShaperNode` on the baked curve in parallel with a dry gain.
//   bounce   `OfflineDistortionStage` reads the same table with the same interpolation.
//
// The runtime itself loads on demand and can take seconds (`requestPythonEngine`), so
// until it is ready — and when it failed — the stage is *unavailable* with the reason:
// `VoiceDistortion` plays the note undistorted and says so (no native shaper sounds
// like an erf, so there is nothing honest to substitute). Selecting this source asks
// the runtime to load, so choosing it is what makes it available.

import { engineTelemetry } from '../utils/engineTelemetry';
import { log } from '../utils/log';
import { getPythonRuntime, requestPythonEngine } from '../pyodide/pythonEngineStore';
import { pyodideSamplesToFloat32, type PyodideLike, type PyodideSamplesProxy } from '../utils/pyodideBuffers';
import {
    GPU_DISTORTION_CURVE_COUNT,
    GPU_DISTORTION_DRIVE_STEPS,
    GPU_DISTORTION_TABLE_SIZE,
    gpuDistortionBankProblem,
    gpuDistortionCurveIndex,
} from './backends/gpuDistortion';
import { PYODIDE_DISTORTION_MAX_GAIN } from './backends/pyodideDistortion';
import type { DistortionStage } from './distortionStages';
import type { PythonRuntimeView } from './PyodideFilter';
import { TableDistortionNode, type DistortionCurve } from './TableDistortionNode';

const LOADING = 'the Python runtime is still loading';

/** The last line of a Python traceback is the one that says what went wrong. */
function lastLine(e: unknown): string {
    if (!(e instanceof Error)) return String(e);
    return e.message.split('\n').filter(Boolean).pop() ?? e.message;
}

export class PyodideDistortion implements DistortionStage {
    /** After a failed bake, how long before it is tried again. */
    static readonly RETRY_AFTER_MS = 2000;

    /** Every curve, curve-major; null until a bake succeeds. */
    private bank: DistortionCurve | null = null;
    private failedAt = -Infinity;
    /** Why the last bake failed, or null. */
    failure: string | null = null;

    private readonly runtime: () => PythonRuntimeView;
    private readonly load: (requestedBy: string) => Promise<PyodideLike | null>;
    private readonly now: () => number;

    constructor(
        runtime: () => PythonRuntimeView = getPythonRuntime,
        load: (requestedBy: string) => Promise<PyodideLike | null> = requestPythonEngine,
        now: () => number = () => Date.now(),
    ) {
        this.runtime = runtime;
        this.load = load;
        this.now = now;
    }

    get isReady(): boolean {
        return this.bank !== null;
    }

    /**
     * Why `acquire` would return null right now, or null when it would not. A missing
     * bank is baked here once the runtime is ready (a few ms, once; at most once per
     * retry window after a failure), and an unrequested runtime is asked to load.
     */
    unavailableReason(context: BaseAudioContext): string | null {
        if (typeof context.createWaveShaper !== 'function') return 'WaveShaperNode is unavailable on this context';
        if (this.bank) return null;
        const r = this.runtime();
        if (r.status === 'failed') return `the Python runtime failed to load${r.reason ? ` (${r.reason})` : ''}`;
        if (r.status === 'not-requested') {
            // Selecting the source is the ask. The load reports its own failure; a note must not wait for it.
            void this.load('pyodide-distortion').catch(() => undefined);
            return LOADING;
        }
        if (r.status !== 'ready' || !r.pyodide) return LOADING;
        if (this.failure && this.now() - this.failedAt < PyodideDistortion.RETRY_AFTER_MS) return this.failure;
        return this.bake(r.pyodide);
    }

    /**
     * Like `unavailableReason`, for a bounce: waits for the runtime (which a bounce may
     * do; the request has its own timeout) and bakes. Null when the bank is ready, else why not.
     */
    async whenReady(): Promise<string | null> {
        if (this.bank) return null;
        const r = this.runtime();
        if (r.status === 'failed') return `the Python runtime failed to load${r.reason ? ` (${r.reason})` : ''}`;
        const pyodide = r.status === 'ready' && r.pyodide ? r.pyodide : await this.load('pyodide-distortion-bounce');
        if (!pyodide) return 'the Python runtime is unavailable';
        if (this.bank) return null;
        if (this.failure && this.now() - this.failedAt < PyodideDistortion.RETRY_AFTER_MS) return this.failure;
        return this.bake(pyodide);
    }

    /** A node on `context` for one voice, or null while unavailable. */
    acquire(context: BaseAudioContext): TableDistortionNode | null {
        if (this.unavailableReason(context)) return null;
        try {
            return new TableDistortionNode(this, context);
        } catch (e) {
            this.failure = `WaveShaperNode creation failed: ${e instanceof Error ? e.message : String(e)}`;
            return null;
        }
    }

    /** The baked curve for curve `index` (a view into the bank, never copied), or null before the bake. */
    curveAt(index: number): DistortionCurve | null {
        if (!this.bank) return null;
        const i = Math.min(GPU_DISTORTION_DRIVE_STEPS, Math.max(0, Math.round(index)));
        return this.bank.subarray(i * GPU_DISTORTION_TABLE_SIZE, (i + 1) * GPU_DISTORTION_TABLE_SIZE);
    }

    /** The curve a `drive` knob value selects (what a bounce reads). */
    tableForDrive(drive: number): DistortionCurve | null {
        return this.curveAt(gpuDistortionCurveIndex(drive));
    }

    /** Forget the bank (a later note bakes again). */
    dispose(): void {
        this.bank = null;
        this.failure = null;
        this.failedAt = -Infinity;
    }

    private fail(reason: string): string {
        // Not announced to the user here: nothing has lost anything until a voice asks
        // for the distortion, and `VoiceDistortion` reports the substitution then. The
        // console line is once per distinct reason, not once per retry or per note.
        if (this.failure !== reason) console.warn(`[PyodideDistortion] unavailable: ${reason}`);
        this.failure = reason;
        this.failedAt = this.now();
        return reason;
    }

    /** One Python call, one copy out. Null when the bank is ready, else why not. */
    private bake(pyodide: PyodideLike): string | null {
        const t0 = typeof performance !== 'undefined' ? performance.now() : this.now();
        let samples: Float32Array | null;
        try {
            const proxy = pyodide.globals.get('generate_distortion_bank')(
                GPU_DISTORTION_DRIVE_STEPS, GPU_DISTORTION_TABLE_SIZE, PYODIDE_DISTORTION_MAX_GAIN,
            ) as PyodideSamplesProxy;
            samples = pyodideSamplesToFloat32(proxy);
        } catch (e) {
            return this.fail(`the Python bake threw: ${lastLine(e)}`);
        }
        if (!samples) return this.fail('the Python bake returned no samples');
        // Our own copy: the proxy's buffer is Python's to reuse, and a view must never be a SharedArrayBuffer's.
        const bank = new Float32Array(samples.length);
        bank.set(samples);
        const problem = gpuDistortionBankProblem(bank, 'Python');
        if (problem) return this.fail(problem);

        this.bank = bank;
        this.failure = null;
        const ms = (typeof performance !== 'undefined' ? performance.now() : this.now()) - t0;
        try {
            engineTelemetry.recordLatency('pyodide-distortion-bank', ms);
            engineTelemetry.registerResolution(
                'distortion',
                'pyodide',
                `ready (${GPU_DISTORTION_CURVE_COUNT} curves × ${GPU_DISTORTION_TABLE_SIZE}, ${ms.toFixed(1)} ms)`,
            );
        } catch {
            /* telemetry is best-effort */
        }
        log.debug(`[PyodideDistortion] baked ${GPU_DISTORTION_CURVE_COUNT} curves in ${ms.toFixed(1)} ms`);
        return null;
    }
}
