// src/audio-worklets/open303/openrb338LiveVoice.ts
// One openrb-338 303 voice (#1729): a handle on the shared openrb338.wasm
// instance, driven the way the voice core drives a hyphon_native voice.
//
// The module's ABI is immediate (no event ring), so this class keeps the
// frame-sorted schedule hyphon::EventSchedule keeps natively, and renders the
// way hyphon::renderSplit does (emscripten/core/voice.h): render up to the next
// event's frame, apply it, continue. An event whose frame has passed (or 0)
// lands on the first frame of the block; events on one frame keep their push
// order; a cancel drops the note events scheduled before it.
//
// Real-time rules: nothing here allocates after `create` except a heap view
// when the module's memory was replaced (another part creating a voice can
// grow it — never this voice's render, see docs/audio-engine/openrb338-voice.md
// "Memory"), and no call into the module may throw out of `render`: a trap
// poisons the shared instance and the voice goes silent; the processor then
// steps the part down to Stock Open303.

import { OPENRB338_MODE_IDS, type Openrb338Mode } from '../openrb338';
import { VoiceEvent } from '../../shared/rt/hyphonNativeExports';
import type { Openrb338Host } from './openrb338Host';

/** Engine-private event: a ReBirth rest step (`openrb303_rest`). */
export const OPENRB338_REST_EVENT = VoiceEvent.Engine + 1;

/** Frames the module's render buffer holds; a longer block is rendered in pieces. */
const OPENRB338_MAX_FRAMES = 1024;

/** Pending events one voice holds (hyphon::NativeVoice uses a ring of 256). */
const SCHEDULE_CAPACITY = 256;

/** Param ids are OPEN303_PARAM_IDS (0..8); the module also takes 64..72. */
const PARAM_SHADOW_SIZE = 73;

const isNoteType = (type: number) =>
    type === VoiceEvent.NoteOn || type === VoiceEvent.NoteOff || type === OPENRB338_REST_EVENT;

export class Openrb338LiveVoice {
    private readonly host: Openrb338Host;
    private handle = 0;
    private ptr = 0;
    private heap: Float32Array | null = null;
    private modeValue: Openrb338Mode = 'v2';
    /** A mode switch for the next block's first frame (-1 = none). */
    private pendingMode = -1;
    private bitExactValue = false;

    // ── Schedule (frame order, stable): typed storage, no per-event allocation ──
    private readonly frames = new Float64Array(SCHEDULE_CAPACITY);
    private readonly types = new Uint16Array(SCHEDULE_CAPACITY);
    private readonly targets = new Int32Array(SCHEDULE_CAPACITY);
    private readonly values = new Float32Array(SCHEDULE_CAPACITY);
    private count = 0;
    /** Events refused because the schedule was full. */
    dropped = 0;

    constructor(host: Openrb338Host) {
        this.host = host;
    }

    get isReady(): boolean {
        return this.handle !== 0 && !this.host.poisoned;
    }

    /** The module handle, 0 when not created (or destroyed). */
    get voiceHandle(): number {
        return this.handle;
    }

    get mode(): Openrb338Mode {
        return this.modeValue;
    }

    /** True at a 44.1 kHz host: the output is openrb-338's, bit for bit. */
    get bitExact(): boolean {
        return this.bitExactValue;
    }

    get supportsRest(): boolean {
        return this.host.hasRest;
    }

    /** Why the voice stopped, when the shared instance trapped. */
    get failure(): string | null {
        return this.host.poisonReason;
    }

    get pending(): number {
        return this.count;
    }

    /**
     * Create the voice (`openrb303_create` + its render buffer) and replay
     * `params` (set ids only). Allocates inside the module: setup, never from
     * process(). Returns a reason on failure, `null` on success.
     */
    create(sampleRate: number, mode: Openrb338Mode, params?: ParamShadow): string | null {
        if (this.handle !== 0) return null;
        if (this.host.poisoned) return this.host.poisonReason;
        const x = this.host.exports;
        try {
            const handle = x.openrb303_create(sampleRate, OPENRB338_MODE_IDS[mode]) >>> 0;
            if (handle === 0) {
                return `openrb303_create(${sampleRate}, ${mode}) returned 0 (rate outside 8–384 kHz, or all 16 voices of the instance in use)`;
            }
            const ptr = x.openrb303_buffer(handle, OPENRB338_MAX_FRAMES) >>> 0;
            if (ptr === 0 || (ptr & 3) !== 0) {
                x.openrb303_destroy(handle);
                return `openrb303_buffer returned an unusable pointer (${ptr})`;
            }
            this.handle = handle;
            this.ptr = ptr;
            this.modeValue = mode;
            this.bitExactValue = this.host.hasBitExactProbe
                ? (x as unknown as { openrb303_is_bit_exact(h: number): number }).openrb303_is_bit_exact(handle) === 1
                : sampleRate === 44100;
            params?.replay((id, value) => x.openrb303_set_param(handle, id, value));
            this.refreshHeap();
            return null;
        } catch (e) {
            this.host.poison(e);
            this.handle = 0;
            return this.host.poisonReason;
        }
    }

    /**
     * Vintage ↔ 2.0 on the live handle: no reset, held and queued notes keep
     * sounding. Applied on the next block's first frame, after the events
     * already queued for it (a note landing there gets the old mode's amp
     * constants, then the engine switches — ReBirth's msg 36 order).
     */
    setMode(mode: Openrb338Mode): void {
        this.modeValue = mode;
        this.pendingMode = OPENRB338_MODE_IDS[mode];
    }

    /** A param now (the voice is not being rendered). */
    setParamNow(paramId: number, value: number): void {
        this.call((x, h) => x.openrb303_set_param(h, paramId, value));
    }

    /**
     * Queue an event for absolute `frame` (0 = the next block). CancelNotes is
     * not queued: it drops the note events queued before it, as
     * hyphon::EventSchedule::absorb does. False when the schedule is full.
     */
    schedule(frame: number, type: number, target: number, value: number): boolean {
        if (type === VoiceEvent.CancelNotes) {
            this.cancelNotes();
            return true;
        }
        if (this.count === SCHEDULE_CAPACITY) {
            this.dropped++;
            return false;
        }
        let i = this.count;
        while (i > 0 && this.frames[i - 1] > frame) {
            this.frames[i] = this.frames[i - 1];
            this.types[i] = this.types[i - 1];
            this.targets[i] = this.targets[i - 1];
            this.values[i] = this.values[i - 1];
            i--;
        }
        this.frames[i] = frame;
        this.types[i] = type;
        this.targets[i] = target;
        this.values[i] = value;
        this.count++;
        return true;
    }

    /** Drop the note events still queued; params stay. */
    cancelNotes(): void {
        let kept = 0;
        for (let i = 0; i < this.count; i++) {
            if (isNoteType(this.types[i])) continue;
            if (kept !== i) {
                this.frames[kept] = this.frames[i];
                this.types[kept] = this.types[i];
                this.targets[kept] = this.targets[i];
                this.values[kept] = this.values[i];
            }
            kept++;
        }
        this.count = kept;
    }

    /**
     * The voice stops being rendered (engine switch): drop its pending notes,
     * apply its pending params, release (`all_notes_off`, ReBirth's stop).
     */
    quiesce(): void {
        this.cancelNotes();
        const pending = this.count;
        this.count = 0;
        if (!this.isReady) return;
        try {
            for (let i = 0; i < pending; i++) this.apply(i);
            if (this.pendingMode >= 0) this.host.exports.openrb303_set_mode(this.handle, this.pendingMode);
            this.pendingMode = -1;
            this.host.exports.openrb303_all_notes_off(this.handle);
        } catch (e) {
            this.host.poison(e);
        }
    }

    /**
     * Render one block starting at absolute frame `blockStart` into the
     * channels, times `gain`, applying every event due inside it on its frame.
     * Never throws: on a trap the channels are silenced and false is returned.
     */
    render(
        blockStart: number,
        frames: number,
        left: Float32Array | undefined,
        right: Float32Array | undefined,
        gain: number,
    ): boolean {
        if (!this.isReady) {
            left?.fill(0);
            right?.fill(0);
            return false;
        }
        try {
            const blockEnd = blockStart + frames;
            let pos = 0;
            let i = 0;
            // The first frame's events (late ones too), then a pending mode switch.
            for (; i < this.count && this.frames[i] <= blockStart && this.frames[i] < blockEnd; i++) this.apply(i);
            if (this.pendingMode >= 0) {
                this.host.exports.openrb303_set_mode(this.handle, this.pendingMode);
                this.pendingMode = -1;
            }
            for (; i < this.count; i++) {
                const frame = this.frames[i];
                if (frame >= blockEnd) break;
                const at = frame > blockStart ? frame - blockStart : 0;
                if (at > pos) {
                    this.renderRange(pos, at, left, right, gain);
                    pos = at;
                }
                this.apply(i);
            }
            this.erasePrefix(i);
            if (pos < frames) this.renderRange(pos, frames, left, right, gain);
            return true;
        } catch (e) {
            this.host.poison(e);
            left?.fill(0);
            right?.fill(0);
            return false;
        }
    }

    /** Free the handle (the part switched away or was destroyed). */
    destroy(): void {
        const h = this.handle;
        this.handle = 0;
        this.count = 0;
        this.pendingMode = -1;
        this.heap = null;
        if (h === 0 || this.host.poisoned) return;
        try {
            this.host.exports.openrb303_destroy(h);
        } catch (e) {
            this.host.poison(e);
        }
    }

    // ── Internals ────────────────────────────────────────────────────────────

    private renderRange(
        from: number,
        to: number,
        left: Float32Array | undefined,
        right: Float32Array | undefined,
        gain: number,
    ): void {
        const x = this.host.exports;
        for (let pos = from; pos < to; ) {
            const n = Math.min(OPENRB338_MAX_FRAMES, to - pos);
            x.openrb303_render(this.handle, n);
            const heap = this.refreshHeap();
            const offset = this.ptr >>> 2;
            if (gain === 1) {
                const src = heap.subarray(offset, offset + n);
                if (left) left.set(src, pos);
                if (right) right.set(src, pos);
            } else {
                for (let k = 0; k < n; k++) {
                    const s = heap[offset + k] * gain;
                    if (left) left[pos + k] = s;
                    if (right) right[pos + k] = s;
                }
            }
            pos += n;
        }
    }

    private apply(i: number): void {
        const x = this.host.exports;
        const h = this.handle;
        const target = this.targets[i];
        switch (this.types[i]) {
            case VoiceEvent.NoteOn:
                x.openrb303_note_on(h, target, this.values[i]);
                break;
            case VoiceEvent.NoteOff:
                x.openrb303_note_off(h, target);
                break;
            case VoiceEvent.Param:
                x.openrb303_set_param(h, target, this.values[i]);
                break;
            case VoiceEvent.AllNotesOff:
                x.openrb303_all_notes_off(h);
                break;
            case OPENRB338_REST_EVENT:
                (x as unknown as { openrb303_rest?: (h: number, n: number, v: number) => void })
                    .openrb303_rest?.(h, target, this.values[i]);
                break;
            default:
                // Ramps, mutes, expressions: the ReBirth 303 has no such input.
                break;
        }
    }

    private erasePrefix(n: number): void {
        if (n === 0) return;
        if (n >= this.count) {
            this.count = 0;
            return;
        }
        this.frames.copyWithin(0, n, this.count);
        this.types.copyWithin(0, n, this.count);
        this.targets.copyWithin(0, n, this.count);
        this.values.copyWithin(0, n, this.count);
        this.count -= n;
    }

    /** A view of the module's memory; re-made only if the memory was replaced. */
    private refreshHeap(): Float32Array {
        const buffer = this.host.exports.memory.buffer;
        if (this.heap === null || this.heap.buffer !== buffer) this.heap = new Float32Array(buffer);
        return this.heap;
    }

    /** An immediate call; a trap poisons the instance instead of throwing. */
    private call(fn: (x: Openrb338Host['exports'], handle: number) => void): void {
        if (!this.isReady) return;
        try {
            fn(this.host.exports, this.handle);
        } catch (e) {
            this.host.poison(e);
        }
    }
}

/**
 * The last value the part sent for each param id, so a voice created later
 * (the module arrived, or Vintage/2.0 was picked after the knobs moved) starts
 * where the other 303 engines are. Fixed storage.
 */
export class ParamShadow {
    private readonly values = new Float32Array(PARAM_SHADOW_SIZE);
    private readonly set = new Uint8Array(PARAM_SHADOW_SIZE);

    record(paramId: number, value: number): void {
        if (paramId >= 0 && paramId < PARAM_SHADOW_SIZE && Number.isInteger(paramId)) {
            this.values[paramId] = value;
            this.set[paramId] = 1;
        }
    }

    replay(apply: (paramId: number, value: number) => void): void {
        for (let id = 0; id < PARAM_SHADOW_SIZE; id++) {
            if (this.set[id] === 1) apply(id, this.values[id]);
        }
    }
}
