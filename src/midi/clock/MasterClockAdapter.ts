import { midiOutStore } from '../../stores/midiOutStore';
import { midiPortManager } from '../MidiPortManager';
import { AudioTimeMap } from './audioTimeMap';
import { InternalClockAdapter } from './InternalClockAdapter';
import { MIDI_PPQN, type StartPlanner, type StepCallback, type TransportClock, type TransportSyncTelemetry } from './types';

const SCHEDULE_AHEAD_SEC = 0.5;

/**
 * Master mode: internal AudioWorklet clock + MIDI Start/Stop/Clock on selected output.
 */
export class MasterClockAdapter implements TransportClock {
  private internal: InternalClockAdapter;
  private context: AudioContext;
  private tempo: number;
  private timeMap: AudioTimeMap;
  private outputDeviceId: string | null;
  private running = false;
  private degraded = false;
  private nextPulseIndex = 0;
  private startAudioTime = 0;
  private scheduleTimer: ReturnType<typeof setInterval> | null = null;
  private stepUnsub: (() => void) | null = null;
  private stepListeners = new Set<StepCallback>();
  private readonly planned: boolean;

  constructor(
    context: AudioContext,
    tempo: number,
    swing: number,
    steps: number,
    outputDeviceId: string | null,
    planStart: StartPlanner | null = null,
  ) {
    this.context = context;
    this.tempo = tempo;
    this.outputDeviceId = outputDeviceId;
    this.timeMap = new AudioTimeMap(context);
    this.planned = planStart !== null;
    this.internal = new InternalClockAdapter(context, tempo, swing, steps, planStart
      ? (ctx) => {
          const start = planStart(ctx);
          this.beginMidi(start?.audioTime ?? ctx.currentTime);
          return start;
        }
      : undefined);
    midiPortManager.selectOutput(outputDeviceId);
  }

  start(): void {
    this.degraded = false;
    // With a planner, MIDI starts when the plan is known (see the constructor).
    if (!this.planned) this.beginMidi(this.context.currentTime);
    this.internal.start();
  }

  /** MIDI Start, and the clock pulses from it, at `audioTime`. */
  private beginMidi(audioTime: number): void {
    this.nextPulseIndex = 0;
    this.startAudioTime = audioTime;
    this.timeMap.reanchor(this.context);
    const later = audioTime > this.context.currentTime;
    const sent = later
      ? this.sendTransport(0xfa, this.timeMap.audioToDom(audioTime))
      : this.sendTransport(0xfa);
    if (!sent) this.degraded = true;
    this.running = true;
    this.startScheduler();
  }

  stop(): void {
    this.stopScheduler();
    this.internal.stop();
    this.sendTransport(0xfc);
    this.running = false;
  }

  setTempo(bpm: number): void {
    this.tempo = bpm;
    this.internal.setTempo(bpm);
  }

  setSwing(swing: number): void {
    this.internal.setSwing(swing);
  }

  setSteps(steps: number): void {
    this.internal.setSteps(steps);
  }

  nudge(seconds: number): void {
    this.startAudioTime += seconds;
    this.internal.nudge(seconds);
  }

  resync(): void {
    this.nextPulseIndex = 0;
    this.startAudioTime = this.context.currentTime;
    this.timeMap.reanchor(this.context);
  }

  onStep(cb: StepCallback): () => void {
    this.stepListeners.add(cb);
    if (!this.stepUnsub) {
      this.stepUnsub = this.internal.onStep((step, audioTime, absStep) => {
        for (const listener of this.stepListeners) listener(step, audioTime, absStep);
      });
    }
    return () => this.stepListeners.delete(cb);
  }

  getTelemetry(): TransportSyncTelemetry {
    const outputs = midiPortManager.getOutputs();
    const device = outputs.find((o) => o.id === this.outputDeviceId);
    return {
      mode: 'master',
      state: this.degraded ? 'degraded' : this.running ? 'synced' : 'stopped',
      deviceName: device?.name ?? (this.outputDeviceId ? 'device not found' : null),
      measuredBpm: this.tempo,
      phaseErrorMs: 0,
      jitterMs: 0,
      droppedClocks: 0,
      isPlaying: this.running,
    };
  }

  dispose(): void {
    this.stop();
    this.stepUnsub?.();
    this.stepUnsub = null;
    this.stepListeners.clear();
    this.internal.dispose();
  }

  private sendTransport(status: number, atDomTime?: number): boolean {
    midiPortManager.selectOutput(this.outputDeviceId);
    // The port's delay (#1798) moves the clock with the notes sent to the same device.
    const delay = midiOutStore.portDelayById(this.outputDeviceId);
    if (atDomTime === undefined && delay === 0) return midiPortManager.sendImmediate(status);
    return midiPortManager.send([status], (atDomTime ?? performance.now()) + delay);
  }

  private startScheduler(): void {
    this.stopScheduler();
    this.scheduleTimer = setInterval(() => this.scheduleClockPulses(), 25);
    this.scheduleClockPulses();
  }

  private stopScheduler(): void {
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = null;
    }
  }

  private scheduleClockPulses(): void {
    if (!this.running) return;
    midiPortManager.selectOutput(this.outputDeviceId);

    const nowAudio = this.context.currentTime;
    const endAudio = nowAudio + SCHEDULE_AHEAD_SEC;
    const secPerPulse = 60 / (this.tempo * MIDI_PPQN);
    const delay = midiOutStore.portDelayById(this.outputDeviceId);

    while (this.startAudioTime + this.nextPulseIndex * secPerPulse <= endAudio) {
      const pulseAudio = this.startAudioTime + this.nextPulseIndex * secPerPulse;
      const domTs = this.timeMap.audioToDom(pulseAudio) + delay;
      const sent = midiPortManager.send([0xf8], domTs);
      if (!sent) this.degraded = true;
      this.nextPulseIndex++;
    }
  }
}
