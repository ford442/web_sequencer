/**
 * The metronome (#1812): clicks on the transport clock's own steps, and the
 * count-in before a recording.
 *
 * The click has its own gain and goes straight to the output, after the master.
 * Nothing that taps the master (meters, the resampler, STAGE) hears it, the
 * offline renders behind exports and stems do not know it exists, and a take is
 * captured from the input alone. `setOutput` is where a cue or headphone bus
 * plugs in once there is one.
 */
import { transportClockController } from '@/midi/clock/TransportClockController';
import type { ClockStart } from '@/midi/clock/types';
import { transportMixStore } from '@/stores/transportMixStore';
import { transportGrid } from '@/utils/songMeter';
import type { TransportGrid } from '@/utils/songMeter';
import { clicksForStep, countInClicks, countInSeconds, type Click, type ClickSong } from './clicks';
import { metronomeSettings } from './settings';

const ACCENT_HZ = 1760;
const BEAT_HZ = 1175;
const CLICK_SECONDS = 0.04;
const DECAY_SECONDS = 0.006;

function renderClick(context: BaseAudioContext, hz: number): AudioBuffer {
    const { sampleRate } = context;
    const buffer = context.createBuffer(1, Math.ceil(CLICK_SECONDS * sampleRate), sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
        const t = i / sampleRate;
        data[i] = Math.sin(2 * Math.PI * hz * t) * Math.exp(-t / DECAY_SECONDS);
    }
    return buffer;
}

export class Metronome {
    private context: AudioContext | null = null;
    private output: AudioNode | null = null;
    /** The click's nodes, made for the first click. */
    private sound: { bus: GainNode; accent: AudioBuffer; beat: AudioBuffer } | null = null;
    private readonly pending = new Set<AudioBufferSourceNode>();
    private offs: (() => void)[] = [];
    /** What is being recorded now, by whoever records it. */
    private readonly recorders = new Set<string>();
    private countInAt: { grid: TransportGrid; tempo: number } | null = null;

    attach(context: AudioContext): void {
        if (this.context === context) return;
        this.detach();
        this.context = context;
        this.offs = [
            metronomeSettings.subscribe(() => {
                if (this.sound) this.sound.bus.gain.value = metronomeSettings.getSnapshot().level;
            }),
            transportClockController.onPlannedStart((start) => this.countIn(start)),
            transportClockController.onStop(() => this.cancel()),
        ];
    }

    detach(): void {
        this.offs.splice(0).forEach((off) => off());
        this.cancel();
        this.sound?.bus.disconnect();
        this.sound = null;
        this.context = null;
        this.output = null;
    }

    private soundOf(context: AudioContext): { bus: GainNode; accent: AudioBuffer; beat: AudioBuffer } {
        if (this.sound) return this.sound;
        const bus = context.createGain();
        bus.gain.value = metronomeSettings.getSnapshot().level;
        bus.connect(this.output ?? context.destination);
        this.sound = { bus, accent: renderClick(context, ACCENT_HZ), beat: renderClick(context, BEAT_HZ) };
        return this.sound;
    }

    /** Send the click somewhere else than the main output (a cue bus). */
    setOutput(destination: AudioNode): void {
        this.output = destination;
        this.sound?.bus.disconnect();
        this.sound?.bus.connect(destination);
    }

    /** `who` records from now on, or no longer does. */
    setRecording(who: string, on: boolean): void {
        if (on) this.recorders.add(who);
        else this.recorders.delete(who);
    }

    /** Bars counted in before a PLAY pressed now: only a recording has any. */
    get countInBars(): number {
        return this.recorders.size > 0 ? metronomeSettings.getSnapshot().countInBars : 0;
    }

    /** How long that takes at the song's tempo and meter, or at those of `at`, the bar the run begins on (#1828). */
    leadInSeconds(countInBars = this.countInBars, at: { grid: TransportGrid; tempo: number } | null = null): number {
        this.countInAt = at;
        if (countInBars === 0) return 0;
        const { grid, tempo } = this.countInMeter();
        return countInSeconds(countInBars, grid, tempo);
    }

    private countInMeter(): { grid: TransportGrid; tempo: number } {
        return this.countInAt ?? { grid: transportGrid(transportMixStore.meterRef.current), tempo: transportMixStore.tempoRef.current };
    }

    /** The transport's step handler reached a step: `step` is the song's, or the run's outside the song. */
    onStep(step: number, absStep: number, time: number, song?: ClickSong): void {
        const { mode } = metronomeSettings.getSnapshot();
        if (mode === 'off' || (mode === 'record' && this.recorders.size === 0)) return;
        const first = absStep === transportClockController.startStep;
        this.schedule(clicksForStep(
            { step, absStep, time, first }, transportGrid(transportMixStore.meterRef.current), transportMixStore.tempoRef.current, song,
        ));
    }

    private countIn(start: ClockStart): void {
        this.cancel();
        if (!start.leadInSec) return;
        const { grid, tempo } = this.countInMeter();
        this.schedule(countInClicks(start.audioTime, start.leadInSec, grid, tempo));
    }

    private schedule(clicks: readonly Click[]): void {
        const { context } = this;
        if (!context || clicks.length === 0) return;
        const { bus, accent: accentClick, beat } = this.soundOf(context);
        for (const { at, accent } of clicks) {
            const source = context.createBufferSource();
            source.buffer = accent ? accentClick : beat;
            source.connect(bus);
            source.onended = () => {
                this.pending.delete(source);
                source.disconnect();
            };
            this.pending.add(source);
            source.start(Math.max(0, at));
        }
    }

    /** Silence the clicks still to come. */
    private cancel(): void {
        for (const source of this.pending) {
            source.onended = null;
            source.stop();
            source.disconnect();
        }
        this.pending.clear();
    }
}

export const metronome = new Metronome();
