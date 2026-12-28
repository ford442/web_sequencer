/**
 * Live audio clip playback, main-thread side (#1629 D4 static playback).
 *
 * The linear player calls `step()` once per song step, with the step's
 * context frame. The player keeps one worklet voice per sounding clip, or per
 * part of a comp (`playedClips`, #1812):
 *
 *   - a clip whose left edge is within `PREFETCH_SECONDS` gets a voice
 *     *prepared* ahead of time: its feed is filled from the frame it will
 *     start on, so the first block already has audio;
 *   - on the clip's first step (or any step inside it after a seek) the voice
 *     is *armed* with that step's exact frame, and its right edge predicted;
 *     a tempo change re-predicts the edge, an edit or a seek ends the voice
 *     (with a declick) and starts a fresh one. Where a comp changes takes the
 *     two voices overlap by the crossfade;
 *   - where the song position jumps back (the loop braces, the end of the song),
 *     what sounds after the jump is prepared ahead like a clip that begins there;
 *   - PLAY has no second to prepare in: `prime` reads the first page of what a run
 *     starts with while the transport is stopped, and keeps it;
 *   - the pager (`pump`) keeps every voice's feed full a page ahead, reading
 *     the media store a page at a time, so no clip is ever held whole.
 *
 * Mute / solo and the track fader are the worklet's strip gains: a muted
 * track keeps playing silently and comes back in sync.
 *
 * Pure of the DOM: the worklet port, the clock and the media reader are
 * injected (see `audioClipHost.ts` for the live wiring, and the tests).
 */

import type { Arrangement, AudioTrackKey } from '@/types/song';
import { playedClips, type PlayedClip } from '@/arrangement/takes';
import type { SongWrap } from '@/arrangement/songPosition';
import { SabClipRing, type ClipVoiceSpec } from '@/shared/rt/audioClipVoice';
import { clipVoiceSpec, stepSpanSeconds, voiceEnds, type StepClock } from './clipTiming';

/** How far ahead a clip's voice is prepared. */
export const PREFETCH_SECONDS = 1;
/** Frames one page read moves. */
export const PAGE_FRAMES = 8192;
/** A voice that stopped is reused only this long after its last frame. */
const VOICE_RELEASE_SECONDS = 0.25;

export interface ClipPort {
    postMessage(message: unknown, transfer?: Transferable[]): void;
}

export interface MediaReader {
    readFrames(id: string, from: number, count: number): Promise<Float32Array[] | null>;
}

export interface MediaFormat {
    sampleRate: number;
    frames: number;
}

export interface AudioClipPlayerOptions {
    port: ClipPort;
    reader: MediaReader;
    contextRate: number;
    /** The context frame now (`currentTime · sampleRate`). */
    now: () => number;
    voices: number;
    /** Frames each voice's feed holds. */
    capacity: number;
    /** One SAB ring per voice, or null to post pages to the worklet. */
    rings: SabClipRing[] | null;
    /** Output index of each audio track. */
    tracks: readonly AudioTrackKey[];
    /** Media id → format; null while unknown (the clip stays silent). */
    media: (id: string) => MediaFormat | null;
    /** Called once per media id the store does not hold. */
    onMissingMedia?: (id: string) => void;
}

export interface SongStepInfo {
    arrangement: Arrangement;
    /** Song step. */
    pos: number;
    /** Context frame the step sounds on. */
    frame: number;
    /** The clock's absolute step count (swing parity). */
    absStep: number;
    clock: StepClock;
    /** Where the song position jumps back to next: the song's end or the loop braces. */
    wrap: SongWrap;
}

type VoiceState = 'free' | 'prepared' | 'playing';

interface Voice {
    readonly index: number;
    gen: number;
    state: VoiceState;
    clip: PlayedClip | null;
    /** Song step a prepared voice waits for, and whether the step before it plays too. */
    entryPos: number;
    entryJoined: boolean;
    /** Source frame the voice starts at (negative: silence before the first), and the next one to page in. */
    sourceStart: number;
    nextSource: number;
    sourceEnd: number;
    /** Frames handed to the feed since it was prepared. */
    written: number;
    rate: number;
    startFrame: number;
    endFrame: number;
    /** Where it ends unless stopped, and where its clip does. */
    partEndFrame: number;
    clipEndFrame: number;
    reading: boolean;
    busyUntil: number;
}

/**
 * Same clip, same sound. By value: a doc → store projection (a peer's edit, an
 * undo) rebuilds every clip object, and a voice must not restart for that.
 */
function sameClip(a: PlayedClip, b: PlayedClip): boolean {
    return a === b || (a.id === b.id && a.track === b.track && a.mediaId === b.mediaId
        && a.startStep === b.startStep && a.lengthSteps === b.lengthSteps
        && (a.offsetSteps ?? 0) === (b.offsetSteps ?? 0) && a.offsetFrames === b.offsetFrames
        && a.gainDb === b.gainDb && (a.fadeInFrames ?? 0) === (b.fadeInFrames ?? 0)
        && (a.fadeOutFrames ?? 0) === (b.fadeOutFrames ?? 0) && a.warp === b.warp
        && a.part?.clipStart === b.part?.clipStart && a.part?.clipEnd === b.part?.clipEnd
        && a.part?.joinIn === b.part?.joinIn && a.part?.joinOut === b.part?.joinOut);
}

export function hasAudioClips(arrangement: Arrangement): boolean {
    return playedClips(arrangement).length > 0;
}

/** A clip that is about to start sounding, `ahead` steps from now. */
interface Entry {
    clip: PlayedClip;
    pos: number;
    ahead: number;
    joined: boolean;
}

/** What starts within `horizon` steps of `pos`: before the wrap, at it, and after it. */
function entriesAhead(clips: readonly PlayedClip[], pos: number, wrap: SongWrap, horizon: number): Entry[] {
    const entries: Entry[] = [];
    const toWrap = wrap.to - pos;
    for (const clip of clips) {
        const { startStep } = clip;
        if (startStep > pos && startStep < wrap.to) entries.push({ clip, pos: startStep, ahead: startStep - pos, joined: true });
        if (startStep <= wrap.from && wrap.from < startStep + clip.lengthSteps) {
            entries.push({ clip, pos: wrap.from, ahead: toWrap, joined: false });
        } else if (startStep > wrap.from && startStep < wrap.to) {
            entries.push({ clip, pos: startStep, ahead: toWrap + startStep - wrap.from, joined: true });
        }
    }
    return entries.filter((e) => e.ahead > 0 && e.ahead <= horizon);
}

const headKey = (mediaId: string, from: number) => `${mediaId}@${from}`;

export class AudioClipPlayer {
    /** The first pages of what PLAY starts with, by `headKey`. */
    private readonly heads = new Map<string, Float32Array[]>();
    private priming = 0;
    private readonly opts: AudioClipPlayerOptions;
    private readonly voices: Voice[];
    private readonly missing = new Set<string>();
    private lastPos = -1;
    private readonly release: number;

    constructor(options: AudioClipPlayerOptions) {
        this.opts = options;
        this.release = Math.round(VOICE_RELEASE_SECONDS * options.contextRate);
        this.voices = Array.from({ length: options.voices }, (_, index): Voice => ({
            index, gen: 0, state: 'free', clip: null, entryPos: 0, entryJoined: false, sourceStart: 0, nextSource: 0, sourceEnd: 0,
            written: 0, rate: 1, startFrame: 0, endFrame: 0, partEndFrame: 0, clipEndFrame: 0,
            reading: false, busyUntil: -Infinity,
        }));
    }

    /** Voices in use (prepared or playing), for tests and the HUD. */
    activeVoices(): { clipId: string; state: VoiceState }[] {
        return this.voices
            .filter((v) => v.state !== 'free' && v.clip)
            .map((v) => ({ clipId: (v.clip as PlayedClip).id, state: v.state }));
    }

    private trackIndex(track: AudioTrackKey): number {
        return this.opts.tracks.indexOf(track);
    }

    private allocate(now: number): Voice | null {
        let best: Voice | null = null;
        for (const v of this.voices) {
            if (v.state === 'free' && v.busyUntil <= now && (!best || v.busyUntil < best.busyUntil)) best = v;
        }
        return best;
    }

    /** Reserve `voice` for `clip` from song step `entry.pos` on, its feed starting at `sourceStart`. */
    private prepare(voice: Voice, entry: Omit<Entry, 'ahead'>, sourceStart: number, rate: number, media: MediaFormat): void {
        voice.gen = (voice.gen + 1) | 0;
        voice.state = 'prepared';
        voice.clip = entry.clip;
        voice.entryPos = entry.pos;
        voice.entryJoined = entry.joined;
        voice.sourceStart = sourceStart;
        voice.nextSource = Math.max(0, sourceStart);
        voice.sourceEnd = media.frames;
        voice.written = 0;
        voice.rate = rate;
        voice.reading = false;
        // The worklet does not read a voice that is not armed, so its ring can be reset here.
        this.opts.rings?.[voice.index].reset();
        this.opts.port.postMessage({ t: 'prepare', v: voice.index, gen: voice.gen });
        const head = this.heads.get(headKey(entry.clip.mediaId, voice.nextSource));
        if (head) this.feed(voice, head.map((ch) => ch.slice()));
    }

    /**
     * Read ahead for a PLAY that begins on song step `pos`: a run's first step comes
     * a few dozen milliseconds before it sounds, less than a page read can take.
     */
    async prime(arrangement: Arrangement, pos: number, clock: StepClock): Promise<void> {
        const token = ++this.priming;
        const wanted = new Map<string, { id: string; from: number; count: number }>();
        for (const clip of playedClips(arrangement)) {
            const media = this.trackIndex(clip.track) < 0 ? null : this.opts.media(clip.mediaId);
            const placed = media && clipVoiceSpec(clip, pos, 0, (step) => step & 1, clock, this.opts.contextRate, media);
            if (!placed) continue;
            const from = Math.max(0, placed.sourceStart);
            const count = Math.min(PAGE_FRAMES, media.frames - from);
            if (count > 0) wanted.set(headKey(clip.mediaId, from), { id: clip.mediaId, from, count });
        }
        for (const key of this.heads.keys()) if (!wanted.has(key)) this.heads.delete(key);
        await Promise.all([...wanted].map(async ([key, { id, from, count }]) => {
            if (this.heads.has(key)) return;
            // What cannot be read now is reported when it is to be played.
            const page = await this.opts.reader.readFrames(id, from, count).catch(() => null);
            if (page?.length && token === this.priming) this.heads.set(key, page);
        }));
    }

    /** Append a page to a voice's feed. Its arrays are handed over. */
    private feed(voice: Voice, [l, r = null]: (Float32Array | null)[]): void {
        if (!l) return;
        const ring = this.opts.rings?.[voice.index];
        if (ring) {
            ring.write(l, r, 0, l.length);
        } else {
            this.opts.port.postMessage({ t: 'chunk', v: voice.index, gen: voice.gen, l, r }, r ? [l.buffer, r.buffer] : [l.buffer]);
        }
        voice.written += l.length;
        voice.nextSource += l.length;
    }

    private arm(voice: Voice, spec: ClipVoiceSpec): void {
        const clip = voice.clip as PlayedClip;
        voice.state = 'playing';
        voice.startFrame = spec.startFrame;
        voice.endFrame = spec.endFrame;
        voice.partEndFrame = spec.partEndFrame;
        voice.clipEndFrame = spec.clipEndFrame;
        this.opts.port.postMessage({ t: 'arm', v: voice.index, gen: voice.gen, track: this.trackIndex(clip.track), spec });
    }

    private postEnd(voice: Voice): void {
        this.opts.port.postMessage({
            t: 'end', v: voice.index, gen: voice.gen,
            endFrame: voice.endFrame, clipEndFrame: voice.clipEndFrame, partEndFrame: voice.partEndFrame,
        });
    }

    /** End a voice at `frame` (declicked); the slot frees once it is silent. */
    private endVoice(voice: Voice, frame: number): void {
        if (voice.state === 'playing' && frame < voice.endFrame) {
            voice.endFrame = frame;
            this.postEnd(voice);
        }
        this.freeVoice(voice, voice.state === 'playing' ? voice.endFrame : -Infinity);
    }

    private freeVoice(voice: Voice, lastFrame: number): void {
        voice.gen = (voice.gen + 1) | 0;
        voice.state = 'free';
        voice.clip = null;
        voice.reading = false;
        voice.busyUntil = lastFrame + this.release;
    }

    /** Stop everything at `frame` (transport stop, or the linear player switched off). */
    stopAll(frame = this.opts.now()): void {
        this.opts.port.postMessage({ t: 'stopAll', atFrame: frame });
        for (const v of this.voices) {
            if (v.state === 'playing') this.freeVoice(v, Math.min(v.endFrame, frame));
            else if (v.state === 'prepared') this.freeVoice(v, -Infinity);
        }
        this.lastPos = -1;
    }

    step(info: SongStepInfo): void {
        const { arrangement, pos, frame, absStep, clock, wrap } = info;
        const rate = this.opts.contextRate;
        const parityAt = (step: number) => (absStep + step - pos) & 1;
        const advanced = this.lastPos >= 0 && pos === this.lastPos + 1;
        const wrapped = this.lastPos >= 0 && pos === wrap.from && this.lastPos === wrap.to - 1;
        this.lastPos = pos;
        const clips = playedClips(arrangement);
        const byId = new Map<string, PlayedClip>();
        for (const clip of clips) byId.set(clip.id, clip);

        for (const v of this.voices) {
            if (v.state === 'free') continue;
            const clip = v.clip as PlayedClip;
            if (v.state === 'playing' && v.endFrame <= frame) {
                this.freeVoice(v, v.endFrame);
                continue;
            }
            // A jump ends everything; the wrap, only what sounds (what was prepared for it stays). So
            // does an edit of the clip or its removal: an equal clip rebuilt by a load keeps its voice.
            const current = byId.get(clip.id);
            const goesOn = advanced || (wrapped && v.state === 'prepared');
            if (!goesOn || !current || !sameClip(current, clip)) {
                this.endVoice(v, frame);
                continue;
            }
            v.clip = current;
            if (v.state === 'playing') {
                // A tempo change moves the right edge.
                const { partEnd, clipEnd } = voiceEnds(clip, pos, frame, parityAt(pos), clock, rate);
                if (Math.abs(partEnd - v.endFrame) > 1) {
                    v.endFrame = partEnd;
                    v.partEndFrame = partEnd;
                    v.clipEndFrame = clipEnd;
                    this.postEnd(v);
                }
            }
        }

        const formatOf = (clip: PlayedClip): MediaFormat | null => {
            const media = this.opts.media(clip.mediaId);
            if (!media && !this.missing.has(clip.mediaId)) {
                this.missing.add(clip.mediaId);
                this.opts.onMissingMedia?.(clip.mediaId);
            }
            return media;
        };
        const preparedFor = (entry: Omit<Entry, 'ahead'>) => this.voices.find((v) =>
            v.state === 'prepared' && v.clip?.id === entry.clip.id && v.entryPos === entry.pos && v.entryJoined === entry.joined) ?? null;

        // Clips sounding at `pos`.
        for (const clip of clips) {
            if (pos < clip.startStep || pos >= clip.startStep + clip.lengthSteps || this.trackIndex(clip.track) < 0) continue;
            if (this.voices.some((v) => v.state === 'playing' && v.clip?.id === clip.id)) continue;
            const media = formatOf(clip);
            if (!media) continue;
            const joined = advanced && pos === clip.startStep;
            const placed = clipVoiceSpec(clip, pos, frame, parityAt, clock, rate, media, joined);
            if (!placed) continue;
            const entry = { clip, pos, joined };
            let voice = preparedFor(entry);
            if (voice && voice.sourceStart !== placed.sourceStart) {
                this.endVoice(voice, frame);
                voice = null;
            }
            if (!voice) {
                voice = this.allocate(frame);
                if (!voice) continue;
                this.prepare(voice, entry, placed.sourceStart, placed.spec.rate, media);
            }
            this.arm(voice, placed.spec);
        }

        // Clips that start within the prefetch window; a voice prepared for something else is given back.
        const stepSeconds = clock.map ? stepSpanSeconds(pos, pos + 1, 0, clock) : 60 / (Math.max(1, clock.tempo) * 4);
        const horizon = Math.max(1, Math.ceil(PREFETCH_SECONDS / stepSeconds));
        const ahead = entriesAhead(clips, pos, wrap, horizon).filter((e) => this.trackIndex(e.clip.track) >= 0);
        const wanted = new Set(ahead.map(preparedFor));
        for (const v of this.voices) if (v.state === 'prepared' && !wanted.has(v)) this.endVoice(v, frame);
        for (const entry of ahead) {
            if (preparedFor(entry)) continue;
            const media = formatOf(entry.clip);
            if (!media) continue;
            const parity = (absStep + entry.ahead) & 1;
            const placed = clipVoiceSpec(
                entry.clip, entry.pos, 0, (s) => (parity + s - entry.pos) & 1, clock, rate, media, entry.joined,
            );
            const voice = placed ? this.allocate(frame) : null;
            if (placed && voice) this.prepare(voice, entry, placed.sourceStart, placed.spec.rate, media);
        }

        void this.pump();
    }

    /** Free space of a voice's feed now. */
    private space(voice: Voice): number {
        const ring = this.opts.rings?.[voice.index];
        if (ring) return ring.writable();
        const consumed = voice.state === 'playing'
            // Nothing is read during the silence before a take's first frame.
            ? Math.max(0, (this.opts.now() - voice.startFrame) * voice.rate + Math.min(0, voice.sourceStart))
            : 0;
        return Math.max(0, this.opts.capacity - (voice.written - Math.floor(consumed)));
    }

    /** Page media into every voice's feed that has room. Resolves when the reads land. */
    pump(): Promise<void> {
        const reads: Promise<void>[] = [];
        for (const voice of this.voices) {
            if (voice.state === 'free' || voice.reading || !voice.clip || voice.nextSource >= voice.sourceEnd) continue;
            const room = this.space(voice);
            // Small top-ups wait for a page's worth of room, except the first fill.
            if (room <= 0 || (room < PAGE_FRAMES && voice.written > 0)) continue;
            const count = Math.min(room, PAGE_FRAMES, voice.sourceEnd - voice.nextSource);
            const gen = voice.gen;
            const from = voice.nextSource;
            const mediaId = voice.clip.mediaId;
            voice.reading = true;
            reads.push(this.opts.reader.readFrames(mediaId, from, count).then((data) => {
                if (voice.gen !== gen) return;
                voice.reading = false;
                if (!data || data.length === 0) {
                    if (!this.missing.has(mediaId)) {
                        this.missing.add(mediaId);
                        this.opts.onMissingMedia?.(mediaId);
                    }
                    voice.nextSource = voice.sourceEnd;
                    return;
                }
                this.feed(voice, data);
            }, () => {
                if (voice.gen === gen) voice.reading = false;
            }));
        }
        return Promise.all(reads).then(() => undefined);
    }

    /** True while any voice still needs pages (the host keeps its pump timer running). */
    busy(): boolean {
        return this.voices.some((v) => v.state !== 'free');
    }
}
