// src/audio-worklets/openrb338.ts
// openrb-338 TB-303 voice — ABI contract + port stub (#1537 / #1544).
//
// openrb-338 (GPL-3.0-only) is a bit-exact reimplementation of the ReBirth
// 2.01 TB-303 written in Rust. Hyphon exposes its `Tb303` as two selectable
// 303 voices — `openrb338-vintage` and `openrb338-2.0` — driven by the same
// note / slide / accent / param path as every other 303 voice.
//
// Port path (chosen): the Rust `Tb303` + its tables are isolated into a small
// crate and compiled with `cargo build --target wasm32-unknown-unknown` to a
// **separate** `openrb338.wasm` module. It is NOT linked into hyphon_native.wasm,
// so the GPL code stays in its own module.
//
// The module is built by `pnpm run build:wasm:openrb338` (openrb338/, output
// gitignored) and verified bit-exact against openrb-338 by
// `pnpm run verify:openrb338`. Because the project is GPL-3.0-or-later it is
// bundled into the default dist by the Vite plugin in scripts/openrb338-flavour.mjs.
// An opt-out remains available via HYPHON_OPENRB338=0.
//
// This file is the contract that module must satisfy plus the build-time
// detection. `isOpenrb338ModuleBundled()` is true when the module is present.
// The main thread fetches it on the first openrb voice and posts it to the 303
// worklet (`init-openrb338`), which plays it through open303/openrb338LiveVoice.ts.
// Without it the worklet plays Stock Open303 for these voices and says why
// (`openrb338-unavailable`). The persisted voice id is kept either way, so a
// song plays bit-exact in a build that has the module — no migration.
//
// Worklet-safe: no DOM, no fetch (see src/audio-worklets/tsconfig.json).

/** Persisted voice ids (stable forever — saved in songs). */
export const OPENRB338_VINTAGE_MODEL_ID = 'openrb338-vintage' as const;
export const OPENRB338_V2_MODEL_ID = 'openrb338-2.0' as const;

export type Openrb338ModelId = typeof OPENRB338_VINTAGE_MODEL_ID | typeof OPENRB338_V2_MODEL_ID;

/** ReBirth 2.01 sound modes: "Vintage" (the 1.x 303) and "2.0". */
export type Openrb338Mode = 'vintage' | 'v2';

/** Numeric mode id passed across the ABI (`openrb303_set_mode`). */
export const OPENRB338_MODE_IDS: Readonly<Record<Openrb338Mode, number>> = {
    vintage: 0,
    v2: 1,
};

/**
 * NOTE_ON `a0` (an engine-defined arg of the voice-core record) that marks a
 * slide into the note. The native 303 engines ignore it; the openrb voice
 * glides on it (open303/openrb338LiveVoice.ts).
 */
export const OPENRB338_SLIDE_ARG = 1;

/**
 * NOTE_ON / NOTE_OFF `a0` that marks a ReBirth rest step (divergence 2): the
 * note-on is `openrb303_rest` (pitch, decay and accent state, no gate) and
 * the note-off half a step later is passed on while nothing is held. Only
 * the openrb route sends it; the worklet keeps it from the native voices,
 * which would play it as a note.
 */
export const OPENRB338_REST_ARG = 2;

/**
 * NOTE_ON / NOTE_OFF `a0` that marks a ReBirth rest step with its slide flag
 * set (divergence 3): the note-on is `openrb303_rest_slide`, which keeps the
 * core's slide flag on, so the rest's half-step note-off is skipped and the
 * next note arrives legato. The note-off goes the way a rest's does. A
 * module without the optional export plays it as a plain rest.
 */
export const OPENRB338_SLIDING_REST_ARG = 3;

/** Whether a note record's `a0` marks a rest step (plain or sliding), which only the openrb voice may hear. */
export function isOpenrb338RestArg(a0: number): boolean {
    return a0 === OPENRB338_REST_ARG || a0 === OPENRB338_SLIDING_REST_ARG;
}

/** ABI revision the worklet speaks. The module reports its own via `openrb303_abi_version`. */
export const OPENRB338_ABI_VERSION = 1;

/**
 * Whether this build can load `openrb338.wasm`. A build-time define
 * (scripts/openrb338-flavour.mjs) that reaches the main thread and every
 * worklet bundle; absent (false) under Vitest unless a test stubs it.
 *
 * True only says the module can be fetched. Whether it actually plays is a
 * runtime answer: a fetch, compile or ABI failure still arrives as
 * `openrb338-unavailable` (engines/openrb338Status.ts).
 */
export function isOpenrb338ModuleBundled(): boolean {
    return typeof __HYPHON_OPENRB338__ !== 'undefined' && __HYPHON_OPENRB338__ === true;
}

export function isOpenrb338Model(id: string | undefined): id is Openrb338ModelId {
    return id === OPENRB338_VINTAGE_MODEL_ID || id === OPENRB338_V2_MODEL_ID;
}

/** Sound mode a voice id selects (`undefined` for non-openrb ids). */
export function openrb338ModeForModel(id: string | undefined): Openrb338Mode | undefined {
    if (id === OPENRB338_VINTAGE_MODEL_ID) return 'vintage';
    if (id === OPENRB338_V2_MODEL_ID) return 'v2';
    return undefined;
}

/**
 * Exports `openrb338.wasm` must provide (C ABI, `extern "C"` / `#[no_mangle]`
 * from the `openrb338/` crate, `src/ffi.rs`). Handles are opaque u32 instance
 * ids (0 = none); the module has no imports, so `instantiate(module, {})`.
 * Pointers come back as i32: read them with `>>> 0`.
 *
 * The core renders 64-sample blocks at 44.1 kHz and takes events at block
 * boundaries, as ReBirth does. At a 44.1 kHz host the output is openrb-338's,
 * bit for bit; at any other rate it is resampled. The module also has three
 * optional exports, which a host probes before using: `openrb303_rest(handle,
 * note, velocity)` plays a ReBirth rest step, `openrb303_rest_slide` plays
 * one with its slide flag set, and
 * `openrb303_is_bit_exact(handle)` reports the 44.1 kHz case. There are also
 * optional param ids: `64 + ctrl` sets ReBirth knob `ctrl` (2..8) to a raw
 * byte, and `72` sets the linear output gain. See
 * docs/audio-engine/openrb338-voice.md (ABI).
 *
 * Params use the shared Open303Param ids (`OPEN303_PARAM_IDS` in
 * open303/shared.ts) with the same normalized ranges the other 303 voices
 * take — cutoff, resonance, env mod, decay, accent, waveform, tuning,
 * volume — so `routeParam` needs no per-voice mapping. The wrapper converts
 * them to ReBirth knob positions (`round(v * 127)`) internally; volume 1.0
 * is ReBirth's default mixer level.
 *
 * Notes follow the hyphon mono-303 convention: a `note_on` while a note is
 * held is a slide (legato) and velocity > 100 is an accent (as
 * ACCENT_VELOCITY_THRESHOLD in open303_wrapper.cpp). A note_off for another
 * note while one is held is dropped as stale. MIDI 36 is ReBirth's pitch
 * origin (C2). Slide time is fixed by the ReBirth model, which has no
 * slide-time knob.
 */
export interface Openrb338Exports {
    readonly memory: WebAssembly.Memory;
    openrb303_abi_version(): number;
    /** New voice at `sampleRate` in `mode` (OPENRB338_MODE_IDS); 0 on failure. */
    openrb303_create(sampleRate: number, mode: number): number;
    openrb303_destroy(handle: number): void;
    openrb303_set_mode(handle: number, mode: number): void;
    openrb303_set_param(handle: number, paramId: number, value: number): void;
    openrb303_note_on(handle: number, note: number, velocity: number): void;
    openrb303_note_off(handle: number, note: number): void;
    openrb303_all_notes_off(handle: number): void;
    /** Pointer to a mono f32 render buffer of `maxFrames`, owned by the voice. */
    openrb303_buffer(handle: number, maxFrames: number): number;
    /** Render `frames` mono samples into the voice's buffer. */
    openrb303_render(handle: number, frames: number): void;
    /** Optional: a ReBirth rest step (probe before use). */
    readonly openrb303_rest?: (handle: number, note: number, velocity: number) => void;
    /** Optional: a ReBirth rest step with its slide flag set (probe before use). */
    readonly openrb303_rest_slide?: (handle: number, note: number, velocity: number) => void;
}

/** The functions ABI 1 requires (the main thread checks a compiled module against them). */
export const OPENRB338_REQUIRED_EXPORTS: readonly Exclude<keyof Openrb338Exports, 'memory'>[] = [
    'openrb303_abi_version',
    'openrb303_create',
    'openrb303_destroy',
    'openrb303_set_mode',
    'openrb303_set_param',
    'openrb303_note_on',
    'openrb303_note_off',
    'openrb303_all_notes_off',
    'openrb303_buffer',
    'openrb303_render',
];

/** True when `exports` satisfies the ABI at the revision this worklet speaks. */
export function supportsOpenrb338(exports: unknown): exports is Openrb338Exports {
    if (!exports || typeof exports !== 'object') return false;
    const x = exports as Record<string, unknown>;
    if (!(x.memory instanceof WebAssembly.Memory)) return false;
    for (const name of OPENRB338_REQUIRED_EXPORTS) {
        if (typeof x[name] !== 'function') return false;
    }
    try {
        return (x.openrb303_abi_version as () => number)() === OPENRB338_ABI_VERSION;
    } catch {
        return false;
    }
}

/** Why the voice cannot play bit-exact when the module is absent. */
export const OPENRB338_UNAVAILABLE_REASON =
    'openrb-338 module is not bundled in this build — playing Stock Open303';
