/**
 * The one place the main thread fetches and compiles `openrb338.wasm`
 * (GPL-3.0-only, optional; docs/audio-engine/openrb338-licensing.md).
 *
 * Two consumers share the compiled `WebAssembly.Module`: the 303 voices
 * (`Openrb338ModuleLink`, posted to `open303-processor`) and the patch bay's
 * openrb low-pass (`openrbLowpassHost`, posted to `openrb-lowpass-processor`).
 * It is fetched and compiled at most once per page and URL; each worklet
 * instantiates it itself.
 *
 * Where the URL comes from:
 *   1. `VITE_OPENRB338_WASM_URL` — a private development build that serves a
 *      locally built `openrb338/pkg/openrb338.wasm` (e.g. from `/@fs/...`);
 *   2. the bundled asset, in the default build
 *      (`virtual:hyphon-openrb338-wasm`, scripts/openrb338-flavour.mjs);
 *   3. neither — a `HYPHON_OPENRB338=0` stub build: no URL, nothing fetched.
 */

import bundledOpenrb338Url from 'virtual:hyphon-openrb338-wasm';
import { OPENRB338_UNAVAILABLE_REASON } from '../../audio-worklets/openrb338';

/** Why the module is not available. */
export type OpenrbModuleFailureKind = 'not-bundled' | 'fetch-failed' | 'compile-failed' | 'missing-exports';

export type OpenrbModuleResult =
    /** `bytes` is what a worklet is sent: browsers drop a posted `Module`. */
    | { ok: true; module: WebAssembly.Module; bytes: ArrayBuffer; url: string }
    | { ok: false; kind: OpenrbModuleFailureKind; reason: string };

/** The module URL this build names, or `null` (the default build). */
export function openrbModuleUrl(
    devUrl: unknown = import.meta.env.VITE_OPENRB338_WASM_URL,
    bundledUrl: string | null = bundledOpenrb338Url,
): string | null {
    if (typeof devUrl === 'string' && devUrl.trim().length > 0) return devUrl.trim();
    return typeof bundledUrl === 'string' && bundledUrl.length > 0 ? bundledUrl : null;
}

const NOT_BUNDLED: OpenrbModuleResult = { ok: false, kind: 'not-bundled', reason: OPENRB338_UNAVAILABLE_REASON };

let cached: { url: string; result: Promise<OpenrbModuleResult> } | null = null;

/**
 * Fetch and compile openrb338.wasm once per URL. Never rejects: a missing
 * URL, a failed fetch or a failed compile comes back as `{ ok: false }` with
 * a reason a degradation report can show. No URL means no request at all.
 */
export function loadOpenrb338Module(
    url: string | null = openrbModuleUrl(),
    fetchImpl: typeof fetch = (...args) => fetch(...args),
    compile: (bytes: ArrayBuffer) => Promise<WebAssembly.Module> = (bytes) => WebAssembly.compile(bytes),
): Promise<OpenrbModuleResult> {
    if (!url) return Promise.resolve(NOT_BUNDLED);
    if (cached?.url === url) return cached.result;
    const result = (async (): Promise<OpenrbModuleResult> => {
        let bytes: ArrayBuffer;
        try {
            const response = await fetchImpl(url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            bytes = await response.arrayBuffer();
        } catch (error) {
            console.warn(`[openrb338] ${url} could not be fetched:`, error);
            return { ok: false, kind: 'fetch-failed', reason: `openrb338.wasm could not be fetched (${describe(error)})` };
        }
        try {
            return { ok: true, module: await compile(bytes), bytes, url };
        } catch (error) {
            console.warn(`[openrb338] ${url} failed to compile:`, error);
            return { ok: false, kind: 'compile-failed', reason: `openrb338.wasm failed to compile (${describe(error)})` };
        }
    })();
    cached = { url, result };
    return result;
}

/** Export names of `module` that `required` lists and it lacks. */
export function missingOpenrbExports(module: WebAssembly.Module, required: readonly string[]): string[] {
    const names = new Set(WebAssembly.Module.exports(module).map((e) => e.name));
    return required.filter((name) => !names.has(name));
}

/** Test hook: forget the compiled module. */
export function resetOpenrbModuleCache(): void {
    cached = null;
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
