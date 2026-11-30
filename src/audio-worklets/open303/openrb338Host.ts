// src/audio-worklets/open303/openrb338Host.ts
// The openrb338.wasm instance the 303 worklets share (#1729).
//
// The main thread compiles openrb338.wasm (GPL-3.0-only, optional) and posts
// the WebAssembly.Module to each 303 worklet with `init-openrb338`. Every
// AudioWorkletProcessor of one AudioContext runs in the same global scope, so
// the first module posted is instantiated once and each 303 part takes its own
// voice handle on it (up to 16 per instance). The tables (152 KiB) are built
// once, when the first voice is created.
//
// A trap inside the module (a Rust panic aborts) leaves its slot table
// borrowed, so every later call would trap too: the instance is then
// `poisoned`, every voice on it goes silent, and a later `init-openrb338`
// instantiates a fresh one.
//
// Worklet-safe: no DOM, no fetch.

import { supportsOpenrb338, OPENRB338_ABI_VERSION, type Openrb338Exports } from '../openrb338';

export class Openrb338Host {
    /** Set once a call into the module trapped; never cleared. */
    poisonReason: string | null = null;

    readonly exports: Openrb338Exports;
    /** `openrb303_rest` is an optional export (ABI 1). */
    readonly hasRest: boolean;
    /** `openrb303_is_bit_exact` is an optional export (ABI 1). */
    readonly hasBitExactProbe: boolean;

    constructor(exports: Openrb338Exports) {
        this.exports = exports;
        const x = exports as unknown as Record<string, unknown>;
        this.hasRest = typeof x.openrb303_rest === 'function';
        this.hasBitExactProbe = typeof x.openrb303_is_bit_exact === 'function';
    }

    get poisoned(): boolean {
        return this.poisonReason !== null;
    }

    poison(error: unknown): void {
        if (this.poisonReason !== null) return;
        this.poisonReason = `openrb338.wasm trapped: ${error instanceof Error ? error.message : String(error)}`;
        if (current?.host === this) current = null;
    }
}

/** What `acquireOpenrb338Host` resolves to. */
type Openrb338HostResult =
    | { ok: true; host: Openrb338Host }
    | { ok: false; reason: string };

interface SharedHost {
    /** The posted module, so a repeat post of the same object reuses it. */
    module: WebAssembly.Module;
    promise: Promise<Openrb338HostResult>;
    host: Openrb338Host | null;
}

/** The global scope's instance: pending or ready. A failure or a poison clears it. */
let current: SharedHost | null = null;

/** Why `exports` cannot drive the voice, `null` when it can. */
function openrb338AbiProblem(exports: unknown): string | null {
    if (supportsOpenrb338(exports)) return null;
    const x = (exports ?? {}) as Record<string, unknown>;
    if (!(x.memory instanceof WebAssembly.Memory)) return 'openrb338.wasm exports no memory';
    if (typeof x.openrb303_abi_version !== 'function') return 'openrb338.wasm has no openrb303_* voice exports';
    let version: unknown;
    try {
        version = (x.openrb303_abi_version as () => unknown)();
    } catch (e) {
        return `openrb303_abi_version() trapped: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (version !== OPENRB338_ABI_VERSION) {
        return `openrb338.wasm ABI ${String(version)} does not match the worklet's ABI ${OPENRB338_ABI_VERSION}`;
    }
    return 'openrb338.wasm is missing required openrb303_* exports';
}

/**
 * The shared instance for `module`: instantiated on the first call (the module
 * has no imports), checked with `supportsOpenrb338`. A pending or healthy
 * instance is reused, whichever module object a later post carries (each port
 * message deserializes its own Module wrapper of the same compiled code).
 * Never rejects.
 */
export function acquireOpenrb338Host(module: unknown): Promise<Openrb338HostResult> {
    if (current && !current.host?.poisoned) return current.promise;
    if (!(module instanceof WebAssembly.Module)) {
        return Promise.resolve({ ok: false, reason: 'init-openrb338 carried no WebAssembly.Module' });
    }
    const shared: SharedHost = { module, host: null, promise: Promise.resolve({ ok: false, reason: '' }) };
    shared.promise = instantiate(module).then((result) => {
        if (result.ok) shared.host = result.host;
        else if (current === shared) current = null;
        return result;
    });
    current = shared;
    return shared.promise;
}

async function instantiate(module: WebAssembly.Module): Promise<Openrb338HostResult> {
    let exports: unknown;
    try {
        const instance = await WebAssembly.instantiate(module, {});
        exports = instance.exports;
    } catch (e) {
        return { ok: false, reason: `openrb338.wasm failed to instantiate: ${e instanceof Error ? e.message : String(e)}` };
    }
    const problem = openrb338AbiProblem(exports);
    if (problem !== null) return { ok: false, reason: problem };
    return { ok: true, host: new Openrb338Host(exports as Openrb338Exports) };
}

/** Tests only: forget the shared instance. */
export function resetOpenrb338HostForTests(): void {
    current = null;
}
