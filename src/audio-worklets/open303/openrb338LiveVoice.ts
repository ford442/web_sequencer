// src/audio-worklets/open303/openrb338LiveVoice.ts
// The openrb-338 TB-303 (optional GPL-3.0-only module, #1729) as a live voice
// of open303-processor.
//
// openrb338.wasm is not on the hyphon_native voice core, so this class does
// for it what the native event ring does for the other 303 engines: it keeps
// the part's note / param events in frame order and renders the block in
// pieces, applying each event on its frame. The module itself applies an
// event at its next 64-sample block boundary, as ReBirth does — the same
// cut the offline reference driver (offline/compare303/openrb338Voice.ts)
// makes, so a live render at 44.1 kHz is that render, sample for sample.
//
// Notes follow Hyphon's mono 303 rules, as the native MonoNoteEngine applies
// them to the other 303 engines: a note-on over a held note retriggers, a
// note-off for any other note is stale, and a note held 8 s is released.
// A slide is a NOTE_ON with `a0 = 1` (OPENRB338_SLIDE_ARG, set by playSynth for
// a step slid into): the note-off Hyphon scheduled for the previous note on
// the same frame is dropped, so the note-on lands while that note is held and
// the module glides (ReBirth's form: the gate before a slide stays open).
// Hyphon sends a slid-into note no note-off; the next note-on closes it.
//
// A ReBirth rest step (divergence 2, RBS imports) is a NOTE_ON with `a0 = 2`
// (OPENRB338_REST_ARG): `openrb303_rest`, which opens no gate, then a NOTE_OFF
// with the same arg half a step later, passed to the module only while no
// note is held (it loads the release constants; with a note held it would
// close that note's gate, which ReBirth's rest does not). A slide keeps a
// rest's note-off, which is not the gate it glides from. A module without
// the optional `openrb303_rest` export drops both.
//
// A sliding rest (divergence 3) is the same pair with `a0 = 3`
// (OPENRB338_SLIDING_REST_ARG): `openrb303_rest_slide` keeps the core's slide
// flag on, so the module skips the rest's note-off and plays the next note
// legato. Its note-off is queued and passed on like a rest's. A module with
// `openrb303_rest` but not `openrb303_rest_slide` plays it as a plain rest.
//
// Memory: the module allocates (and may grow its memory) only in
// `openrb303_create` and `openrb303_buffer`, which run here from the message
// handler, never from process(). `openrb303_render` is allocation-free; the
// view is still re-taken if the buffer was replaced, so a grow from another
// part's create can never leave a detached view. A trap (a Rust panic is
// `unreachable`) throws out of render() into process()'s catch, which
// silences the block.
//
// Worklet-safe: no DOM, no fetch.

import { EventType } from '../../shared/rt/eventLayout';
import {
    OPENRB338_ABI_VERSION,
    OPENRB338_MODE_IDS,
    OPENRB338_REST_ARG,
    OPENRB338_SLIDE_ARG,
    OPENRB338_SLIDING_REST_ARG,
    supportsOpenrb338,
    type Openrb338Exports,
    type Openrb338Mode,
} from '../openrb338';

/** Frames one render call covers at most (the voice's buffer size). */
export const OPENRB338_LIVE_MAX_FRAMES = 128;
/** Events one voice holds between blocks; a full queue drops the newest. */
const QUEUE_CAPACITY = 256;
/** Hold limit, as the native MonoNoteEngine (kMaxHoldSeconds). */
const MAX_HOLD_SECONDS = 8;
/** Frames either side of a slide's note-on within which a pending note-off is the previous gate's. */
const SLIDE_GATE_SLACK = 1;

/** What a queued note event is, beyond its type (the `a0` it came with). */
const KIND_PLAIN = 0;
const KIND_SLIDE = 1;
const KIND_REST = 2;
const KIND_SLIDING_REST = 3;

function isRestKind(kind: number): boolean {
    return kind === KIND_REST || kind === KIND_SLIDING_REST;
}

type RestFn = (handle: number, note: number, velocity: number) => void;

function optionalExport(x: Openrb338Exports, name: string): RestFn | null {
    const fn = (x as unknown as Record<string, unknown>)[name];
    return typeof fn === 'function' ? (fn as RestFn) : null;
}

export type Openrb338Instantiation = { exports: Openrb338Exports } | { reason: string };

/**
 * One instance per module URL per AudioWorkletGlobalScope: every 303 part
 * (bass1, bass2, lead, the dual-303 layout) takes its own voice handle from it
 * (up to 16), so the tables are built once.
 */
const instances = new Map<string, Openrb338Instantiation>();

/**
 * Compile and instantiate the module (it has no imports) and check the ABI.
 * Never throws. Compiling here, synchronously, is what keeps `init-openrb338`
 * ahead of the `set-303-model` behind it; the module is some tens of KB.
 */
export function instantiateOpenrb338(bytes: unknown, url?: string): Openrb338Instantiation {
    if (!(bytes instanceof ArrayBuffer)) return { reason: 'openrb338.wasm: no module bytes received' };
    const cached = url === undefined ? undefined : instances.get(url);
    if (cached) return cached;
    let result: Openrb338Instantiation;
    try {
        const exports = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
        if (supportsOpenrb338(exports)) {
            result = { exports };
        } else {
            const version = typeof exports.openrb303_abi_version === 'function'
                ? safeVersion(exports.openrb303_abi_version as () => number)
                : 'none';
            result = { reason: `openrb338.wasm ABI mismatch (module ${version}, worklet speaks ${OPENRB338_ABI_VERSION})` };
        }
    } catch (e) {
        result = { reason: `openrb338.wasm failed to instantiate (${e instanceof Error ? e.message : String(e)})` };
    }
    if (url !== undefined) instances.set(url, result);
    return result;
}

function safeVersion(fn: () => number): string {
    try {
        return String(fn());
    } catch {
        return 'unknown';
    }
}

export class Openrb338LiveVoice {
    private readonly x: Openrb338Exports;
    private handle: number;
    /** Byte offset of the voice's render buffer in module memory. */
    private readonly ptr: number;
    private heap: Float32Array;

    // Pending events, sorted by frame (stable), in [start, end).
    private readonly frames = new Float64Array(QUEUE_CAPACITY);
    private readonly types = new Uint16Array(QUEUE_CAPACITY);
    private readonly targets = new Int32Array(QUEUE_CAPACITY);
    private readonly values = new Float32Array(QUEUE_CAPACITY);
    /** KIND_PLAIN / KIND_SLIDE / KIND_REST / KIND_SLIDING_REST per event. */
    private readonly kinds = new Uint8Array(QUEUE_CAPACITY);
    private start = 0;
    private end = 0;
    private dropped = 0;
    /** The note whose gate is open (-1: none), and for how many frames. */
    private held = -1;
    private heldFrames = 0;
    private readonly maxHoldFrames: number;
    /** `openrb303_rest`, probed once; null when the module lacks the optional export. */
    private readonly restFn: RestFn | null;
    /** `openrb303_rest_slide`, probed once; `restFn` stands in when the module lacks it. */
    private readonly restSlideFn: RestFn | null;

    private constructor(x: Openrb338Exports, handle: number, ptr: number, sampleRate: number) {
        this.x = x;
        this.handle = handle;
        this.ptr = ptr;
        this.heap = new Float32Array(x.memory.buffer);
        this.maxHoldFrames = Math.round(sampleRate * MAX_HOLD_SECONDS);
        this.restFn = optionalExport(x, 'openrb303_rest');
        this.restSlideFn = this.restFn && (optionalExport(x, 'openrb303_rest_slide') ?? this.restFn);
    }

    /** A voice at `sampleRate` in `mode`, or `null` when the module refuses (rate, 16 voices in use). */
    static create(x: Openrb338Exports, sampleRate: number, mode: Openrb338Mode): Openrb338LiveVoice | null {
        try {
            const handle = x.openrb303_create(sampleRate, OPENRB338_MODE_IDS[mode]) >>> 0;
            if (handle === 0) return null;
            const ptr = x.openrb303_buffer(handle, OPENRB338_LIVE_MAX_FRAMES) >>> 0;
            if (ptr === 0) {
                x.openrb303_destroy(handle);
                return null;
            }
            return new Openrb338LiveVoice(x, handle, ptr, sampleRate);
        } catch {
            return null;
        }
    }

    get isReady(): boolean {
        return this.handle !== 0;
    }

    /** 1 at a 44.1 kHz host (the module's output is the core's), when the module says. */
    get isBitExact(): boolean | null {
        const probe = (this.x as unknown as Record<string, unknown>).openrb303_is_bit_exact;
        if (!this.isReady || typeof probe !== 'function') return null;
        return (probe as (h: number) => number)(this.handle) === 1;
    }

    /** Vintage ↔ 2.0: the engine switches at the next block, notes keep sounding. */
    setMode(mode: Openrb338Mode): void {
        if (this.isReady) this.x.openrb303_set_mode(this.handle, OPENRB338_MODE_IDS[mode]);
    }

    setParamNow(paramId: number, value: number): void {
        if (this.isReady) this.x.openrb303_set_param(this.handle, paramId, value);
    }

    /**
     * Queue one voice-core event for `frame` (EventType ids; NOTE_ON: target
     * note, value velocity, `a0` OPENRB338_SLIDE_ARG for a slide or
     * OPENRB338_REST_ARG for a rest step, OPENRB338_SLIDING_REST_ARG for a
     * sliding one; NOTE_OFF: the same `a0` for its note-off; PARAM_SET: target param id). CANCEL_NOTES applies at
     * once, as the native ring takes it. False when the queue is full, or for
     * a rest the module cannot play.
     */
    push(frame: number, type: number, target: number, value: number, a0 = 0): boolean {
        if (type === EventType.CancelNotes) {
            this.cancelNotes();
            return true;
        }
        const isNote = type === EventType.NoteOn || type === EventType.NoteOff;
        const slidingRest = isNote && a0 === OPENRB338_SLIDING_REST_ARG;
        const rest = slidingRest || (isNote && a0 === OPENRB338_REST_ARG);
        if (rest && !this.restFn) return false;
        const slide = type === EventType.NoteOn && a0 === OPENRB338_SLIDE_ARG;
        if (slide) this.dropGateBefore(frame);
        if (this.end === QUEUE_CAPACITY) this.compact();
        if (this.end === QUEUE_CAPACITY) {
            this.dropped++;
            return false;
        }
        let i = this.end++;
        while (i > this.start && this.frames[i - 1] > frame) {
            this.frames[i] = this.frames[i - 1];
            this.types[i] = this.types[i - 1];
            this.targets[i] = this.targets[i - 1];
            this.values[i] = this.values[i - 1];
            this.kinds[i] = this.kinds[i - 1];
            i--;
        }
        this.frames[i] = frame;
        this.types[i] = type;
        this.targets[i] = target;
        this.values[i] = value;
        this.kinds[i] = slidingRest ? KIND_SLIDING_REST : rest ? KIND_REST : slide ? KIND_SLIDE : KIND_PLAIN;
        return true;
    }

    /** A slide at `frame`: the previous note's pending note-off would close the gate it glides from. */
    private dropGateBefore(frame: number): void {
        let w = this.start;
        for (let r = this.start; r < this.end; r++) {
            // A rest's note-off closes no gate: it stays.
            if (
                this.types[r] === EventType.NoteOff &&
                !isRestKind(this.kinds[r]) &&
                this.frames[r] <= frame + SLIDE_GATE_SLACK
            ) continue;
            this.copy(r, w++);
        }
        this.end = w;
    }

    private copy(from: number, to: number): void {
        if (from === to) return;
        this.frames[to] = this.frames[from];
        this.types[to] = this.types[from];
        this.targets[to] = this.targets[from];
        this.values[to] = this.values[from];
        this.kinds[to] = this.kinds[from];
    }

    /** Events refused because the queue was full (for a bounded log). */
    get droppedEvents(): number {
        return this.dropped;
    }

    /** Drop queued notes (a transport stop); queued params still land. */
    cancelNotes(): void {
        let w = this.start;
        for (let r = this.start; r < this.end; r++) {
            const t = this.types[r];
            if (t === EventType.NoteOn || t === EventType.NoteOff) continue;
            this.copy(r, w++);
        }
        this.end = w;
    }

    /** Before the voice stops being rendered: drop notes, apply params, release. */
    quiesce(): void {
        this.cancelNotes();
        while (this.start < this.end) this.applyNext();
        this.start = this.end = 0;
        this.held = -1;
        if (this.isReady) this.x.openrb303_all_notes_off(this.handle);
    }

    /**
     * Render `frames` frames starting at absolute frame `blockStart` into
     * both channels, times `gain`, applying each queued event on its frame.
     */
    render(blockStart: number, frames: number, left: Float32Array | undefined, right: Float32Array | undefined, gain: number): void {
        let done = 0;
        while (done < frames) {
            const now = blockStart + done;
            while (this.start < this.end && this.frames[this.start] <= now) this.applyNext();
            let until = frames;
            if (this.start < this.end) until = Math.min(frames, Math.max(done + 1, Math.ceil(this.frames[this.start] - blockStart)));
            until = Math.min(until, done + OPENRB338_LIVE_MAX_FRAMES);
            if (this.held >= 0) {
                // Stuck-note guard: release on the frame the hold limit is reached.
                if (this.heldFrames >= this.maxHoldFrames) this.release();
                else until = Math.min(until, done + this.maxHoldFrames - this.heldFrames);
            }
            this.renderChunk(done, until - done, left, right, gain);
            if (this.held >= 0) this.heldFrames += until - done;
            done = until;
        }
        if (this.start === this.end) this.start = this.end = 0;
    }

    destroy(): void {
        if (!this.isReady) return;
        try {
            this.x.openrb303_destroy(this.handle);
        } finally {
            this.handle = 0;
            this.start = this.end = 0;
            this.held = -1;
        }
    }

    private renderChunk(offset: number, n: number, left: Float32Array | undefined, right: Float32Array | undefined, gain: number): void {
        this.x.openrb303_render(this.handle, n);
        const buffer = this.x.memory.buffer;
        if (this.heap.buffer !== buffer) this.heap = new Float32Array(buffer);
        const base = this.ptr >>> 2;
        const heap = this.heap;
        if (gain === 1) {
            const src = heap.subarray(base, base + n);
            left?.set(src, offset);
            right?.set(src, offset);
            return;
        }
        for (let i = 0; i < n; i++) {
            const s = heap[base + i] * gain;
            if (left) left[offset + i] = s;
            if (right) right[offset + i] = s;
        }
    }

    private applyNext(): void {
        const i = this.start++;
        if (!this.isReady) return;
        const target = this.targets[i];
        const value = this.values[i];
        switch (this.types[i]) {
            case EventType.NoteOn:
                if (isRestKind(this.kinds[i])) {
                    // No gate opens, so nothing is held after it. Over a held
                    // note the module slides the pitch itself (Voice::rest).
                    const fn = this.kinds[i] === KIND_SLIDING_REST ? this.restSlideFn : this.restFn;
                    fn?.(this.handle, target, value);
                    break;
                }
                // Retrigger over a held note unless this is a slide: the module
                // reads a note-on while one is held as legato.
                if (this.held >= 0 && this.kinds[i] !== KIND_SLIDE) this.release();
                this.x.openrb303_note_on(this.handle, target, value);
                this.held = target;
                this.heldFrames = 0;
                break;
            case EventType.NoteOff:
                if (isRestKind(this.kinds[i])) {
                    // ReBirth's half-step note-off of a rest: only with no gate open.
                    // After a sliding rest the module skips it itself.
                    if (this.held < 0) this.x.openrb303_note_off(this.handle, target);
                } else if (target === this.held) {
                    this.release(); // else stale: dropped
                }
                break;
            case EventType.Param:
            case EventType.ParamRamp: // no ramps in the ReBirth model: the end value, on its frame
                this.x.openrb303_set_param(this.handle, target, value);
                break;
            case EventType.AllNotesOff:
                this.x.openrb303_all_notes_off(this.handle);
                this.held = -1;
                break;
        }
    }

    private release(): void {
        this.x.openrb303_note_off(this.handle, this.held);
        this.held = -1;
    }

    private compact(): void {
        if (this.start === 0) return;
        const n = this.end - this.start;
        this.frames.copyWithin(0, this.start, this.end);
        this.types.copyWithin(0, this.start, this.end);
        this.targets.copyWithin(0, this.start, this.end);
        this.values.copyWithin(0, this.start, this.end);
        this.kinds.copyWithin(0, this.start, this.end);
        this.start = 0;
        this.end = n;
    }
}
