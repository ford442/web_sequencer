/**
 * Records the armed input onto an audio track (#1812).
 *
 *   ARM   opens the input and keeps it running (`liveInput.ts`), so REC starts
 *         without a wait and every take has the same latency
 *   REC   starts the take, then the transport (count-in or pre-roll first). The
 *         take runs from here on, so what is played ahead of the bar is in the
 *         file and a slip brings it back
 *   steps `PassTracker` notes which song steps the take covers: from the bar the
 *         recording begins on, each round of the loop braces, or the punch range
 *   stop  the take runs on until the last step has come back through the input,
 *         the worker turns it into media, and one edit puts it on the track
 *
 * Every pass is a take over the same media, `offsetFrames` into it: the pass's
 * first frame plus the latency (`latency.ts`), counted from the take's first
 * sample. All of these are frames of one AudioContext, so nothing is rounded to
 * a step and nothing is cut from the file.
 *
 * The page never holds the audio. What it does with the browser is injected, so
 * the tests run it against a clock of their own.
 */
import type { AudioTrackKey } from '@/types/song';
import { activeRange } from '@/arrangement/songPosition';
import { addAudioTrack, registerMedia } from '@/arrangement/audioTracks';
import { placeTakes, type NewTake } from '@/arrangement/takes';
import { liveProject } from '@/collab/liveProject';
import { audioTrackStore } from '@/stores/audioTrackStore';
import { arrangementStore } from '@/stores/songRecordStore';
import {
    patchTimelineRecord,
    timelineRecordStore,
    timelineTap,
    type TimelineRecordHost,
} from '@/stores/timelineRecordStore';
import { songTempoMap } from '@/stores/tempoMapStore';
import { STEPS_PER_BEAT } from '@/arrangement/tempoMap';
import { transportMixStore } from '@/stores/transportMixStore';
import { transportGrid } from '@/utils/songMeter';
import type { ImportedTake } from '../takeProtocol';
import type { StartTakeOptions, TakeSession } from '../takeRecorder';
import { placementLatencyFrames } from '../latency';
import type { LiveInput } from '../liveInput';
import { PassTracker, type PassPlan, type RecordedPass } from './passTracker';

/** Recorded past the last step, on top of the latency: the crossfade out of a comp reads it. */
const TAIL_SECONDS = 0.05;

export interface TimelineRecorderDeps {
    host: () => TimelineRecordHost | null;
    openInput: (context: AudioContext) => Promise<LiveInput>;
    startTake: (options: StartTakeOptions) => Promise<TakeSession>;
    importTake: (id: string) => Promise<ImportedTake>;
    discardTake: (id: string) => Promise<void>;
    /** The media is in the store: draw it from these peaks. */
    primePeaks: (media: ImportedTake) => void;
    /** The metronome's part: clicks and count-in while this is on. */
    setRecording: (on: boolean) => void;
    onTransportStop: (cb: () => void) => () => void;
}

interface Run {
    session: TakeSession;
    /** Made on the first song step, which says where the song is. */
    tracker: PassTracker | null;
    /** Song step last heard. */
    pos: number;
    track: AudioTrackKey;
}

/** What to record when the song is at `pos`: up to the punch range, round the loop, or from the next bar on. */
export function planPasses(pos: number): PassPlan {
    const arrangement = arrangementStore.getSnapshot();
    const punch = activeRange(arrangement, 'punch');
    if (punch && pos <= punch.from) return { begin: { step: punch.from }, end: punch.to, loop: null };
    const loop = activeRange(arrangement, 'loop');
    if (loop && pos < loop.to) return { begin: { step: loop.from }, end: null, loop };
    return { begin: { everySteps: transportGrid(transportMixStore.meterRef.current).stepsPerBar }, end: null, loop: null };
}

/** The passes that become takes, and which of them plays: the last one that went all the way round. */
export function takesOfPasses(passes: readonly RecordedPass[], stepsPerBeat: number): { kept: RecordedPass[]; chosen: number } {
    // The stub of a round the user stopped in is not a take.
    const kept = passes.filter((p, i) => i === 0 || p.complete || p.endStep - p.startStep >= stepsPerBeat);
    const complete = kept.map((p) => p.complete).lastIndexOf(true);
    return { kept, chosen: complete < 0 ? kept.length - 1 : complete };
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class TimelineRecorder {
    private readonly deps: TimelineRecorderDeps;
    private input: LiveInput | null = null;
    private run: Run | null = null;
    /** REC was pressed again before the take had started. */
    private cancelled = false;
    private arming = 0;

    constructor(deps: TimelineRecorderDeps) {
        this.deps = deps;
        deps.onTransportStop(() => { void this.stop(); });
    }

    /** The input takes come from, while a track is armed: calibrating it is exact to the sample. */
    get openInput(): LiveInput | null {
        return this.input;
    }

    /** Arm `track`, or none. Ignored while a take runs. */
    async arm(track: AudioTrackKey | null): Promise<void> {
        const { phase } = timelineRecordStore.getSnapshot();
        if (phase === 'waiting' || phase === 'recording' || phase === 'placing') return;
        const attempt = ++this.arming;
        if (!track) {
            this.closeInput();
            patchTimelineRecord({ armed: null, phase: 'off', message: null });
            return;
        }
        const context = this.deps.host()?.context;
        if (!context) return;
        patchTimelineRecord({ armed: track, phase: this.input ? 'ready' : 'off', message: null });
        if (this.input) return;
        try {
            const input = await this.deps.openInput(context);
            if (attempt !== this.arming) {
                input.close();
                return;
            }
            this.input = input;
            input.track.addEventListener('ended', this.onInputEnded);
            const notes = [
                ...(input.fellBackToDefault ? ['The chosen input is gone: recording from the default one.'] : []),
                ...(input.keptProcessing.length ? [`The browser kept ${input.keptProcessing.join(', ')} on for this input.`] : []),
            ];
            patchTimelineRecord({ phase: 'ready', message: notes.join(' ') || null });
        } catch (err) {
            if (attempt === this.arming) patchTimelineRecord({ armed: null, phase: 'off', message: `Could not open the input: ${errorText(err)}` });
        }
    }

    private closeInput(): void {
        this.input?.track.removeEventListener('ended', this.onInputEnded);
        this.input?.close();
        this.input = null;
    }

    /** The device was unplugged, or the permission taken back: keep what there is. */
    private readonly onInputEnded = () => {
        void this.stop().then(() => this.arm(null)).then(() => patchTimelineRecord({ message: 'The input was disconnected.' }));
    };

    /** The REC button while a track is armed. */
    async toggle(): Promise<void> {
        const { phase } = timelineRecordStore.getSnapshot();
        if (phase === 'ready') await this.start();
        else if (phase === 'waiting' || phase === 'recording') await this.stop();
    }

    private async start(): Promise<void> {
        const host = this.deps.host();
        const { armed } = timelineRecordStore.getSnapshot();
        if (!host || !this.input || !armed) return;
        const blocked = host.blocked();
        if (blocked) {
            patchTimelineRecord({ message: blocked });
            return;
        }
        this.cancelled = false;
        patchTimelineRecord({ phase: 'waiting', pass: 0, message: null });
        try {
            const session = await this.deps.startTake({ context: host.context, input: this.input, purpose: 'take' });
            await session.started;
            if (this.cancelled) {
                await session.abort();
                patchTimelineRecord({ phase: 'ready' });
                return;
            }
            this.run = { session, tracker: null, pos: 0, track: armed };
            timelineTap.onStep = (pos, time) => this.onStep(pos, Math.round(time * host.context.sampleRate));
            this.deps.setRecording(true);
            await host.playSong();
        } catch (err) {
            this.endRun();
            patchTimelineRecord({ phase: 'ready', message: `Could not record: ${errorText(err)}` });
        }
    }

    private onStep(pos: number, frame: number): void {
        const { run } = this;
        if (!run) return;
        run.pos = pos;
        run.tracker ??= new PassTracker(planPasses(pos));
        const state = run.tracker.step(pos, frame);
        if (state === 'done') {
            void this.stop(frame);
        } else if (state === 'recording' && timelineRecordStore.getSnapshot().pass !== run.tracker.count) {
            patchTimelineRecord({ phase: 'recording', fromStep: pos, pass: run.tracker.count });
        }
    }

    private endRun(): Run | null {
        const { run } = this;
        this.run = null;
        timelineTap.onStep = null;
        this.deps.setRecording(false);
        return run;
    }

    /** End the take at `frame` (now), and put it on the timeline. */
    private async stop(frame?: number): Promise<void> {
        this.cancelled = true;
        const host = this.deps.host();
        const run = this.endRun();
        if (!run || !host || !this.input) return;
        const { context } = host;
        const rate = context.sampleRate;
        const now = Math.round(context.currentTime * rate);
        const latency = placementLatencyFrames(context, this.input);
        const { passes, lastStepFrame } = run.tracker?.finish(frame ?? now) ?? { passes: [], lastStepFrame: null };
        patchTimelineRecord({ phase: 'placing' });
        let message: string | null = null;
        try {
            if (lastStepFrame === null) {
                await run.session.abort();
            } else {
                // A swung step is up to half a step longer.
                const stepFrames = (60 / (songTempoMap().bpmAt(run.pos / STEPS_PER_BEAT) * 4)) * 1.5 * rate;
                const end = Math.max(now, lastStepFrame + stepFrames) + Math.max(0, latency) + TAIL_SECONDS * rate;
                const meta = await run.session.stop(Math.ceil(end));
                if (meta.startFrame === null) throw new Error('nothing came in from the input');
                const media = await this.deps.importTake(meta.id);
                this.deps.primePeaks(media);
                this.place(run.track, passes, media, meta.id, latency - meta.startFrame);
                await this.deps.discardTake(meta.id).catch(() => undefined);
                if (meta.droppedFrames > 0) message = `${Math.ceil(meta.droppedFrames / rate * 1000)} ms of the input were lost and are silent.`;
            }
        } catch (err) {
            // The take's file is still there: the notice after a reload offers it as a WAV.
            message = `The take is not on the timeline: ${errorText(err)}. Reload the page to save it as a WAV.`;
        }
        patchTimelineRecord({ phase: 'ready', message });
    }

    /** One edit: the media, the track if it is gone, and the takes. `shift` takes a context frame into the take. */
    private place(track: AudioTrackKey, passes: readonly RecordedPass[], media: ImportedTake, takeId: string, shift: number): void {
        const { kept, chosen } = takesOfPasses(passes, transportGrid(transportMixStore.meterRef.current).stepsPerBeat);
        const takes = kept.map((p, i): NewTake => ({
            id: `${takeId}-${i + 1}`, mediaId: media.mediaId, offsetFrames: p.startFrame + shift, startStep: p.startStep, endStep: p.endStep,
        }));
        const added = addAudioTrack(audioTrackStore.getSnapshot(), track);
        const label = takes.length === 1 ? 'record a take' : `record ${takes.length} takes`;
        liveProject.beginGesture();
        liveProject.edit('human', () => {
            const placed = placeTakes(arrangementStore.getSnapshot(), track, takes, chosen);
            const names = placed.arrangement.clips.flatMap((c) => (c.kind === 'audio' && c.id === placed.clipId ? c.takes ?? [] : []))
                .slice(-takes.length).map((t) => t.name);
            const name = `${added.state.tracks.find((t) => t.id === track)?.name ?? track} ${names[0].toLowerCase()}`
                + (names.length > 1 ? `–${names[names.length - 1].replace('Take ', '')}` : '');
            audioTrackStore.set(registerMedia(added.state, media.mediaId, {
                name, sampleRate: media.sampleRate, channels: media.channels, frames: media.frames,
            }));
            arrangementStore.set(placed.arrangement);
        }, label);
    }

    /** The engine goes away: drop the take that runs, close the input. */
    dispose(): void {
        const run = this.endRun();
        void run?.session.abort().catch(() => undefined);
        this.arming++;
        this.closeInput();
        patchTimelineRecord({ armed: null, phase: 'off' });
    }
}
