/**
 * Hands `openrb338.wasm` (GPL-3.0-only, optional) to one `open303-processor`
 * node, lazily (#1728).
 *
 * Nothing is fetched until a part actually selects an openrb voice (or a song
 * loads one): then the shared loader (audio/openrb/openrbModule.ts) fetches
 * and compiles the module once per page, and this link posts it to the node:
 *
 *   { type: 'init-openrb338', data: { bytes, url } }             — available
 *   { type: 'init-openrb338', data: { bytes: null, reason } }    — not bundled / failed
 *
 * The bytes, not the compiled module: Chromium, Firefox and WebKit have each
 * shipped versions that drop a `WebAssembly.Module` posted to an AudioWorklet
 * port (only `messageerror` fires), which left the voice on stock open303.
 *
 * and only then runs the model switch, so the worklet always sees the module
 * (or the reason it is missing) before `set-303-model`. The worklet
 * instantiates it, and reports a missing one through `openrb338-unavailable`
 * with that reason — one reporting path for every failure.
 */

import { OPENRB338_REQUIRED_EXPORTS } from '../audio-worklets/openrb338';
import { loadOpenrb338Module, missingOpenrbExports, type OpenrbModuleResult } from '../audio/openrb/openrbModule';
import { typedPort } from '../shared/rt/workletPort';
import type { Open303InMessage } from '../shared/rt/open303Protocol';

/** The voice module, or why there is none. */
export type Openrb338VoiceModule =
    | { module: WebAssembly.Module; bytes: ArrayBuffer; url: string }
    | { module: null; reason: string };

/** `init-openrb338` payload. */
export type Openrb338InitData =
    | { bytes: ArrayBuffer; url: string }
    | { bytes: null; reason: string };

/** The loader, checked for the voice exports: a module, or why there is none. */
export async function loadOpenrb338VoiceModule(
    load: () => Promise<OpenrbModuleResult> = () => loadOpenrb338Module(),
): Promise<Openrb338VoiceModule> {
    const result = await load();
    if (!result.ok) return { module: null, reason: result.reason };
    const missing = missingOpenrbExports(result.module, OPENRB338_REQUIRED_EXPORTS);
    if (missing.length > 0) {
        return { module: null, reason: `openrb338.wasm lacks the voice exports (${missing.join(', ')})` };
    }
    return { module: result.module, bytes: result.bytes, url: result.url };
}

function initData(voice: Openrb338VoiceModule): Openrb338InitData {
    return voice.module ? { bytes: voice.bytes, url: voice.url } : { bytes: null, reason: voice.reason };
}

export class Openrb338ModuleLink {
    /** The port the module (or its absence) was posted to. */
    private postedTo: MessagePort | null = null;
    private loading: Promise<Openrb338VoiceModule> | null = null;
    /** The latest continuation waiting for the load; earlier ones are superseded. */
    private next: (() => void) | null = null;
    private readonly load: () => Promise<Openrb338VoiceModule>;

    constructor(load: () => Promise<Openrb338VoiceModule> = () => loadOpenrb338VoiceModule()) {
        this.load = load;
    }

    /** Whether `port` already has the module or its absence. */
    hasPosted(port: MessagePort): boolean {
        return this.postedTo === port;
    }

    /**
     * Make sure `port` has the module (or the reason it is missing), then run
     * `then`. Synchronous once posted; otherwise `then` runs after the load,
     * unless a later call replaced it or `port` is no longer current.
     */
    ensure(port: MessagePort, current: () => MessagePort | null, then: () => void): void {
        if (this.postedTo === port) {
            then();
            return;
        }
        this.next = then;
        this.loading ??= this.load();
        void this.loading.then((voice) => {
            if (current() !== port) return;
            if (this.postedTo !== port) {
                typedPort<never, Open303InMessage>(port).postMessage({ type: 'init-openrb338', data: initData(voice) });
                this.postedTo = port;
            }
            const run = this.next;
            this.next = null;
            run?.();
        });
    }

    /** The node went away: a new one needs the module posted again (no refetch). */
    detach(): void {
        this.postedTo = null;
        this.next = null;
    }
}
