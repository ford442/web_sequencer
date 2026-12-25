/**
 * `?perf=gfx`: what the graphics cost, per scene.
 *
 * Counts the animation-frame callbacks the page runs and the time they take,
 * the WebGPU submits and the WebGL draw calls (the 3D Studio is WebGL), and the
 * gap between frames. The probe never requests a frame of its own, so an idle
 * page reads 0. A lazy chunk: nothing here loads without the parameter.
 *
 * Shown in a corner of the page; `__HYPHON_GFX_PERF__.report()` returns the
 * same numbers and `.reset()` starts over.
 */

import { transportPlayhead } from '../sequencer/transportPlayhead';
import { uiModalsStore } from '../stores/uiModalsStore';
import { canvasPixelRatio } from '../webgpu/devicePixelRatio';
import { getGraphicsQuality, type GraphicsQuality } from '../webgpu/graphicsQuality';

type GfxScene = '3d' | 'playing' | 'curve-editor' | 'idle';

/** One scene at one quality level, per second of watching it. */
interface GfxSceneReport {
    scene: GfxScene;
    quality: GraphicsQuality;
    seconds: number;
    frameCallbacksPerSecond: number;
    gpuSubmitsPerSecond: number;
    webglDrawsPerSecond: number;
    /** Main-thread time inside frame callbacks. */
    scriptMsPerSecond: number;
    /** Gap between animated frames; null when nothing animated. */
    frameMsP50: number | null;
    frameMsP95: number | null;
}

interface GfxPerfApi {
    report(): GfxSceneReport[];
    reset(): void;
}

declare global {
    interface Window {
        __HYPHON_GFX_PERF__?: GfxPerfApi;
    }
}

const WINDOW_MS = 1000;
/** A longer gap is a pause between animations, not a slow frame. */
const MAX_FRAME_GAP_MS = 500;
/** Enough for ten minutes at 120 Hz. */
const MAX_GAPS = 72_000;

interface Counters {
    callbacks: number;
    submits: number;
    draws: number;
    scriptMs: number;
    gaps: number[];
}

const newCounters = (): Counters => ({ callbacks: 0, submits: 0, draws: 0, scriptMs: 0, gaps: [] });

function currentScene(): GfxScene {
    if (uiModalsStore.getSnapshot().is3DMode) return '3d';
    if (transportPlayhead.get().step >= 0) return 'playing';
    if (document.querySelector('[aria-label^="Curve editor for"]')) return 'curve-editor';
    return 'idle';
}

function percentile(sorted: readonly number[], p: number): number | null {
    if (sorted.length === 0) return null;
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

const round = (value: number, digits = 1): number => Number(value.toFixed(digits));

/** Run `onCall` before each call of a prototype method. Returns the undo. */
function countCalls(proto: object | undefined, method: string, onCall: () => void): () => void {
    const found: unknown = proto && Reflect.get(proto, method);
    if (!proto || typeof found !== 'function') return () => undefined;
    const original = found as (...args: unknown[]) => unknown;
    Reflect.set(proto, method, function counted(this: unknown, ...args: unknown[]): unknown {
        onCall();
        return original.apply(this, args);
    });
    return () => {
        Reflect.set(proto, method, original);
    };
}

export function startGfxProbe(): () => void {
    let live = newCounters();
    let lastFrame = 0;
    const totals = new Map<string, Counters & { scene: GfxScene; quality: GraphicsQuality; ms: number }>();

    const request = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => request.call(window, (time) => {
        live.callbacks += 1;
        // Callbacks of one frame share its timestamp.
        if (time !== lastFrame) {
            const gap = time - lastFrame;
            if (lastFrame > 0 && gap < MAX_FRAME_GAP_MS) live.gaps.push(gap);
            lastFrame = time;
        }
        const start = performance.now();
        try {
            callback(time);
        } finally {
            live.scriptMs += performance.now() - start;
        }
    });

    const onDraw = () => { live.draws += 1; };
    const gl = globalThis.WebGL2RenderingContext?.prototype;
    const undo = [
        countCalls(globalThis.GPUQueue?.prototype, 'submit', () => { live.submits += 1; }),
        ...['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']
            .map((method) => countCalls(gl, method, onDraw)),
    ];

    const report = (): GfxSceneReport[] => [...totals.values()].map((t) => {
        const seconds = t.ms / 1000;
        const gaps = [...t.gaps].sort((a, b) => a - b);
        const p50 = percentile(gaps, 0.5);
        const p95 = percentile(gaps, 0.95);
        return {
            scene: t.scene,
            quality: t.quality,
            seconds: round(seconds),
            frameCallbacksPerSecond: round(t.callbacks / seconds),
            gpuSubmitsPerSecond: round(t.submits / seconds),
            webglDrawsPerSecond: round(t.draws / seconds),
            scriptMsPerSecond: round(t.scriptMs / seconds, 2),
            frameMsP50: p50 === null ? null : round(p50),
            frameMsP95: p95 === null ? null : round(p95),
        };
    });

    const overlay = document.createElement('pre');
    overlay.id = 'gfx-perf';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:100000;margin:0;padding:8px;'
        + 'background:rgba(0,0,0,.8);color:#7dd3fc;font:11px/1.4 ui-monospace,monospace;user-select:text;';
    document.body.appendChild(overlay);

    const render = () => {
        const cells = (values: readonly (string | number | null)[]) =>
            values.map((v, i) => (i === 0 ? String(v).padEnd(20) : String(v ?? '-').padStart(9))).join('');
        overlay.textContent = [
            `quality ${getGraphicsQuality()} · canvas ratio ${canvasPixelRatio()} · per second`,
            cells(['scene', 'frames', 'submits', 'gl draws', 'script ms', 'p50 ms', 'p95 ms']),
            ...report().map((r) => cells([
                `${r.scene} (${r.quality})`, r.frameCallbacksPerSecond, r.gpuSubmitsPerSecond,
                r.webglDrawsPerSecond, r.scriptMsPerSecond, r.frameMsP50, r.frameMsP95,
            ])),
        ].join('\n');
    };

    let windowKey = '';
    let windowStart = performance.now();
    const closeWindow = () => {
        const scene = currentScene();
        const quality = getGraphicsQuality();
        const key = `${scene}|${quality}`;
        const end = performance.now();
        // A window in which the scene changed belongs to neither: opening and
        // closing one costs work that staying in it does not.
        if (key === windowKey) {
            const total = totals.get(key) ?? { ...newCounters(), scene, quality, ms: 0 };
            total.ms += end - windowStart;
            total.callbacks += live.callbacks;
            total.submits += live.submits;
            total.draws += live.draws;
            total.scriptMs += live.scriptMs;
            total.gaps = total.gaps.concat(live.gaps).slice(-MAX_GAPS);
            totals.set(key, total);
        }
        windowKey = key;
        windowStart = end;
        live = newCounters();
        render();
    };
    const timer = window.setInterval(closeWindow, WINDOW_MS);
    render();

    window.__HYPHON_GFX_PERF__ = {
        report,
        reset: () => {
            totals.clear();
            windowKey = '';
        },
    };

    return () => {
        window.clearInterval(timer);
        window.requestAnimationFrame = request;
        undo.forEach((fn) => fn());
        overlay.remove();
        delete window.__HYPHON_GFX_PERF__;
    };
}
